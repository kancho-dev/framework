import test from 'node:test';
import { summarize } from './rollups.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const sql = (db, text) => execFileSync('sqlite3', [db, text]);
const run = fileURLToPath(new URL('./analyze.mjs', import.meta.url));
const step = (step_index, model, created_at = '2026-12-01T00:00:00Z') => ({ type: 'PLANNER_RESPONSE', step_index, status: 'DONE', model, created_at, input_tokens: 1000, output_tokens: 2000, cache_read_tokens: 3000 });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agy-analysis-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [app, cli, scan, out] = ['app','cli','workspace','out'].map(name => join(root, name));
  for (const dir of [app, cli, scan, out]) await mkdir(dir);
  const db = dir => join(dir, 'conversation_summaries.db');
  for (const dir of [app, cli]) sql(db(dir), 'PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT, nesting_depth INT);');
  async function add(dir, id, uris, steps, parent = '') {
    sql(db(dir), `INSERT INTO conversation_summaries VALUES('${id}','${JSON.stringify(uris.map(p => pathToFileURL(p).href))}','2026-12-01','${parent}',0)`);
    if (!steps) return;
    const logs = join(dir,'brain',id,'.system_generated','logs');
    await mkdir(logs,{recursive:true});
    const transcript = steps.map(s => typeof s === 'string' ? s : JSON.stringify(s)).join('\n');
    for (const name of ['transcript_full.jsonl','transcript.jsonl']) await writeFile(join(logs,name),transcript);
  }
  async function report() {
    execFileSync(process.execPath,[run,'--workspace',scan,'--out',out,'--source','antigravity','--antigravity-home',app,'--antigravity-cli-home',cli]);
    return JSON.parse(await readFile(join(out,'report.v1.json'),'utf8'));
  }
  return { app, cli, scan, out, db, add, report };
}

test('canonical requests, one partition, dated pricing, provenance and warm replay', async t => {
  const { app, cli, scan, out, db, add, report } = await fixture(t);
  const nested = join(scan,'a b');
  await writeFile(join(out,'sources.json'), JSON.stringify({self:{root:scan,catchAllId:'other',workspaces:[{id:'nested',root:nested}]}}));
  const pre = step(1,'gemini-4-carbon-high','2026-11-30T23:59:59Z');
  const post = step(2,'gemini-4-carbon-medium');
  await add(cli,'parent',[scan,nested],[{type:'USER_INPUT',step_index:0},pre,{...pre,status:'RUNNING'}, pre,post,
    step(3,'gemini-4-hydrogen-xhigh'),step(4,'gemini-4-neon-low'),step(5,'gemini-4-carbon-xhigh'),
    {...step(6,'gemini-4-neon-high'),input_tokens:null}, step(7,'x'),{...step(7,'x'),input_tokens:1},
    {...step(8,'x'),type:'CHECKPOINT'},step(9,'x','invalid'),'{']);
  await add(app,'parent',[scan],null); // mirror, not owner
  await add(app,'outside',[scan+'-other'],[pre]);
  await add(app,'child',[scan],[pre],'parent');
  const before = await readdir(cli);
  const first = await report();
  assert.deepEqual(await readdir(cli),before,'no native WAL sidecars created');
  assert.deepEqual(first.records, (await report()).records);
  assert.equal(first.records.length,6);
  assert.ok(first.records.every(r => r.workspaceId==='nested' && r.sessionTopicId==='ag-step-0' && r.identityClass==='native' && r.sessionBrowserPath==='antigravity:parent'));
  const by = n => first.records.find(r => r.messageId === `ag-step-${n}`);
  assert.deepEqual([1,2,3,4,5].map(n => by(n).estimatedCost),[0.0223,0.0446,0.016725,0.03345,null]);
  assert.equal(by(6).tokens.input.value,null);
  assert.equal(by(6).estimatedCostClass,'estimated-partial');
  assert.equal(by(1).totalTokens,6000);
  assert.equal(by(1).recordedCost,null);
  assert.equal(by(1).provider,null);
  assert.equal(by(1).tokens.cacheWrite.value,null);
  assert.ok(first.report.warnings.some(w=>w.warning.includes('Conflicting')));
  // Reattribute without touching transcript; override base-model price on a warm cache.
  sql(db(cli), `UPDATE conversation_summaries SET workspace_uris='${JSON.stringify([pathToFileURL(scan).href])}'`);
  await writeFile(join(out,'pricing.json'), JSON.stringify({models:[{model:'gemini-4-carbon',input:1,output:1,cacheRead:1}]}));
  const updated = await report();
  assert.ok(updated.records.every(r=>r.workspaceId==='other'));
  assert.equal(updated.records.find(r=>r.messageId==='ag-step-2').estimatedCost,0.006);
});

test('report and session costs distinguish unavailable, measured zero and positive partial usage', async t => {
  const { app, scan, add, report } = await fixture(t);
  const request = { ...step(1, 'gemini-4-neon-high'), input_tokens: undefined, cache_read_tokens: undefined, output_tokens: 0 };
  const cases = [
    ['missing', request, null, 'unknown'],
    ['subprecision', { ...request, model: 'gemini-4-hydrogen-high', cache_read_tokens: 1, output_tokens: undefined }, null, 'unknown'],
    ['zero', { ...request, input_tokens: 0, cache_read_tokens: 0 }, 0, 'estimated'],
    ['partial', { ...request, output_tokens: 10 }, 0.00015, 'estimated-partial'],
  ];
  for (const [id, row] of cases) await add(app, id, [scan], [row]);
  const { records } = await report();
  const { sessionDrivers } = summarize({ records }, [], { byMonth: [], total: 0 });
  for (const [id, , cost, classification] of cases) {
    const record = records.find(r => r.sessionId === id);
    assert.equal(record.estimatedCost, cost, id);
    assert.equal(record.estimatedCostClass, classification, id);
    assert.equal(sessionDrivers.find(s => s.sessionId === id).estimatedCost, cost, id);
  }
  assert.ok(records.find(r => r.sessionId === 'missing').warnings.includes('unknown input tokens'));
});

test('completed checkpoints annotate only the affected session, without adding usage or global warnings', async t => {
  const { app, scan, add, report } = await fixture(t);
  const request = step(1,'gemini-4-neon-high');
  const checkpoint = {type:'CHECKPOINT',status:'DONE',step_index:2,output_tokens:5000};
  await add(app,'compacted',[scan],[request, checkpoint, checkpoint, {...checkpoint,step_index:3,status:'ERROR'}, {...request,step_index:4}]);
  await add(app,'plain',[scan],[request]);
  const r = await report();
  assert.deepEqual(r.report.warnings, []);
  const view = summarize({ records:r.records }, [], {byMonth:[],total:0});
  const compacted = view.sessionDrivers.find(s => s.sessionId === 'compacted');
  assert.equal(compacted.excludedCompactions, 1);
  assert.equal(compacted.recordCount, 2);
  assert.equal(compacted.totalTokens, 12000);
  assert.equal(compacted.estimatedCost, 0.0669);
  assert.equal(view.sessionDrivers.find(s => s.sessionId === 'plain').excludedCompactions, undefined);
});

test('corrupt owner index never borrows mirror ownership or suppresses a healthy source',async t=>{
  const { app,cli,scan,db,add,report }=await fixture(t);
  const steps=[step(1,'gemini-4-neon-high')];
  await add(app,'healthy',[scan],steps);
  await add(app,'unverified',[scan],null);
  await add(cli,'unverified',[scan],steps);
  await writeFile(db(cli),'not sqlite');
  const result=await report();
  assert.deepEqual(result.records.map(r=>r.sessionId),['healthy']);
  assert.ok(result.report.warnings.some(w=>w.warning.includes('index')));
});
