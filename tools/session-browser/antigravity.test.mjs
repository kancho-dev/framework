import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { restoreCommand } from './public/restore-command.js';

const execFileAsync = promisify(execFile);
const baseTmp = await mkdtemp(join(tmpdir(), 'ag-sb-'));
const workspaceRoot = join(baseTmp, 'my workspace');
const subWorkspace = join(workspaceRoot, 'nested');
const siblingWorkspace = join(baseTmp, 'my workspace-other');
const appHome = join(baseTmp, 'antigravity');
const cliHome = join(baseTmp, 'antigravity-cli');
const piRoot = join(baseTmp, 'pi-sessions');

await Promise.all([
  mkdir(subWorkspace, { recursive: true }),
  mkdir(siblingWorkspace, { recursive: true }),
  mkdir(appHome, { recursive: true }),
  mkdir(cliHome, { recursive: true }),
  mkdir(piRoot, { recursive: true }),
]);
await writeFile(join(workspaceRoot, 'AGENTS.md'), '# test\n');

const SCHEMA_SQL = `
  PRAGMA journal_mode=WAL;
  CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    step_count INTEGER NOT NULL DEFAULT 0,
    last_modified_time DATETIME NOT NULL,
    workspace_uris TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '',
    agent_name TEXT NOT NULL DEFAULT '',
    parent_conversation_id TEXT NOT NULL DEFAULT '',
    nesting_depth INTEGER NOT NULL DEFAULT 0,
    app_data_dir TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE conversation_parents (
    conversation_id TEXT PRIMARY KEY,
    parent_id TEXT NOT NULL
  ) WITHOUT ROWID;
`;

function initDb(dbPath, insertsSql, { removeWal = false } = {}) {
  execFileSync('sqlite3', [dbPath, `${SCHEMA_SQL}\n${insertsSql}\nPRAGMA wal_checkpoint(TRUNCATE);`]);
  if (removeWal) {
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) execFileSync('rm', ['-f', `${dbPath}${suffix}`]);
    }
  }
}

const wsUri = pathToFileURL(workspaceRoot).href;
const subUri = pathToFileURL(subWorkspace).href;
const siblingUri = pathToFileURL(siblingWorkspace).href;
const sqlQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

// App/IDE DB: parent, child, cross-indexed CLI row (empty title), conflicting duplicate owned by App in siblingWorkspace,
// ambiguous duplicate, and out-of-workspace session.
initDb(join(appHome, 'conversation_summaries.db'), `
  INSERT INTO conversation_summaries VALUES
    ('app-parent-1', 'App session title', 'App preview', 6, '2026-11-26 10:00:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-1', '', '', 0, 'antigravity'),
    ('app-child-1', 'Child research run', 'Child preview', 2, '2026-11-26 10:05:00.000000+00:00', ${sqlQuote(JSON.stringify([subUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-1', '', 'app-parent-1', 1, 'antigravity'),
    ('cli-shared-1', '', 'CLI preview from app db', 4, '2026-11-25 09:21:10.149008+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'default-cli-project', '', '', 0, 'antigravity'),
    ('conflict-app-1', 'App-owned other ws', 'Other preview', 2, '2026-11-26 11:00:00.000000+00:00', ${sqlQuote(JSON.stringify([siblingUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-2', '', '', 0, 'antigravity'),
    ('ambiguous-1', 'Ambiguous dup', 'Dup preview', 2, '2026-11-26 11:00:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-1', '', '', 0, 'antigravity'),
    ('other-ws-1', 'Other workspace', 'Other preview', 2, '2026-11-26 11:00:00.000000+00:00', ${sqlQuote(JSON.stringify([siblingUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-2', '', '', 0, 'antigravity');
`);

// CLI DB: quiescent WAL (no -wal/-shm), authoritative CLI parent + CLI child linked ONLY via conversation_parents table,
// conflicting secondary row claiming workspaceRoot + CLI source for conflict-app-1, ambiguous dup, and 0-step ghost row.
initDb(join(cliHome, 'conversation_summaries.db'), `
  INSERT INTO conversation_summaries VALUES
    ('cli-shared-1', 'Authoritative CLI title', 'CLI preview', 4, '2026-11-25 09:21:10.149008+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'default-cli-project', '', '', 0, 'antigravity-cli'),
    ('cli-child-1', 'CLI subagent', 'CLI child preview', 2, '2026-11-25 09:25:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'default-cli-project', '', '', 0, 'antigravity-cli'),
    ('cli-depth-child', 'Depth-only CLI subagent', '', 2, '2026-11-25 09:26:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'default-cli-project', '', '', 1, 'antigravity-cli'),
    ('conflict-app-1', 'Conflicting CLI secondary', 'Bad override', 2, '2026-11-26 11:05:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'default-cli-project', '', '', 0, 'antigravity-cli'),
    ('ambiguous-1', 'Ambiguous dup', 'Dup preview', 2, '2026-11-26 11:00:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'default-cli-project', '', '', 0, 'antigravity-cli'),
    ('cli-ghost-0', '', '', 0, '0001-01-01 00:00:00+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'default-cli-project', '', '', 0, 'antigravity-cli');
  INSERT INTO conversation_parents VALUES ('cli-child-1', 'cli-shared-1');
`, { removeWal: true });

async function writeTranscript(rootDir, id, lines) {
  const dir = join(rootDir, 'brain', id, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const body = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';
  await writeFile(join(dir, 'transcript_full.jsonl'), body, 'utf8');
}

await writeTranscript(appHome, 'app-parent-1', [
  { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: '2026-11-26T09:50:00Z', content: 'sys notice' },
  { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T09:51:00Z', content: 'Inspect the workspace' },
  'not-valid-json-line',
  {
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    status: 'DONE',
    created_at: '2026-11-26T09:51:05Z',
    model: 'gemini-4-hydrogen-high',
    input_tokens: 1000,
    cache_read_tokens: 0,
    output_tokens: 100,
    thinking: 'checking files first',
    tool_calls: [{ name: 'read_file', args: { Path: '/tmp/example.txt' } }],
  },
  { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'ERROR', created_at: '2026-11-26T09:51:06Z', content: 'Created At: ...\nFile missing' },
  { step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-26T09:51:07Z', content: 'Unpaired generic step output' },
  { step_index: 5, type: 'ERROR_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: '2026-11-26T09:51:08Z', error: `Native failure: ${'x'.repeat(5000)}` },
  {
    step_index: 6,
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    status: 'DONE',
    created_at: '2026-11-26T09:51:10Z',
    model: 'gemini-4-neon-high',
    input_tokens: 400,
    cache_read_tokens: 1000,
    output_tokens: 200,
    content: 'Here is the summary.',
  },
]);

await writeTranscript(appHome, 'app-child-1', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T10:01:00Z', content: 'Subagent task' },
  // Partial usage (output_tokens only) must not coerce input/cacheRead to 0 or claim complete contextLoad.
  { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-26T10:02:00Z', model: 'gemini-4-neon-high', output_tokens: 5, content: 'Subagent done.' },
]);

await writeTranscript(appHome, 'conflict-app-1', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T11:00:00Z', content: 'App owned in sibling workspace' },
]);

await writeTranscript(appHome, 'other-ws-1', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T11:00:00Z', content: 'Wrong workspace' },
]);

await writeTranscript(appHome, 'ambiguous-1', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T11:00:00Z', content: 'Copy in app' },
]);
await writeTranscript(cliHome, 'ambiguous-1', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T11:00:00Z', content: 'Copy in cli' },
]);

await writeTranscript(cliHome, 'cli-shared-1', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-25T09:10:00Z', content: 'Hello from CLI' },
  { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-25T09:10:05Z', model: 'gemini-4-hydrogen-high', input_tokens: 500, cache_read_tokens: 100, output_tokens: 50, content: 'CLI answer' },
  { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'RUNNING', created_at: '2026-11-25T09:10:06Z', input_tokens: 7, cache_read_tokens: 11, output_tokens: 13, content: 'Unfinished CLI answer' },
]);

await writeTranscript(cliHome, 'cli-depth-child', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-25T09:24:00Z', content: 'Depth-only child prompt' },
  { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-25T09:24:05Z', input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, content: 'Measured zero' },
]);

await writeTranscript(cliHome, 'cli-child-1', [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-25T09:22:00Z', content: 'CLI subagent prompt' },
  { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-25T09:22:04Z', input_tokens: 3, cache_read_tokens: 2, output_tokens: 1, content: 'Measured CLI subagent answer' },
  { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-25T09:22:05Z', model: 'gemini-4-hydrogen-high', content: 'CLI subagent answer' },
]);

await writeFile(join(piRoot, 'pi-1.jsonl'), [
  JSON.stringify({ type: 'session', id: 'pi-1', cwd: workspaceRoot, timestamp: '2026-11-26T08:00:00Z' }),
  JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-11-26T08:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'pi prompt' }] } }),
].join('\n') + '\n');

process.env.SESSION_SOURCES = 'pi,antigravity';
process.env.ANTIGRAVITY_HOME = appHome;
process.env.ANTIGRAVITY_CLI_HOME = cliHome;
process.env.PI_SESSION_ROOT = piRoot;
process.env.WORKSPACE_ROOT = workspaceRoot;
process.env.SESSION_BROWSER_METADATA = join(baseTmp, 'metadata.json');

const { createSessionBrowserHandler } = await import('./server.mjs');
const { createAntigravityAdapter, queryAntigravityDb } = await import('./antigravity.mjs');
const { createSummaryCache } = await import('./summary-cache.mjs');

function startServer() {
  const handler = createSessionBrowserHandler();
  const server = createServer(async (req, res) => { if (!(await handler(req, res))) { res.statusCode = 404; res.end(); } });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

async function getResponse(server, urlPath) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${urlPath}`);
  return { status: res.status, body: await res.json() };
}

test('lists unified App/IDE and CLI sessions, enforces authoritative ownership, excludes conflicts/ambiguity/ghosts, and keeps quiescent CLI DB read-only', async (t) => {
  const server = await startServer();
  t.after(() => server.close());

  const { status, body } = await getResponse(server, '/api/sessions');
  assert.equal(status, 200);
  assert.deepEqual(body.sourceErrors, []);

  const agSessions = body.sessions.filter((s) => s.source === 'antigravity');
  const ids = agSessions.map((s) => s.id);
  assert.deepEqual(ids.sort(), ['app-child-1', 'app-parent-1', 'cli-child-1', 'cli-depth-child', 'cli-shared-1']);
  assert.ok(!ids.includes('other-ws-1'), 'sibling prefix workspace must be excluded');
  assert.ok(!ids.includes('conflict-app-1'), 'secondary CLI row must not pull an App-owned other-workspace session into this workspace');
  assert.ok(!ids.includes('ambiguous-1'), 'ambiguous duplicate transcripts across both roots must be excluded');
  assert.ok(!ids.includes('cli-ghost-0'), 'zero-step ghost row without transcript must be omitted');

  const cliSession = agSessions.find((s) => s.id === 'cli-shared-1');
  assert.equal(cliSession.name, 'Authoritative CLI title');
  assert.equal(cliSession.cliOrigin, true);
  assert.equal(restoreCommand(cliSession), "agy --conversation 'cli-shared-1'");

  const cliChild = agSessions.find((s) => s.id === 'cli-child-1');
  assert.equal(cliChild.parentId, 'cli-shared-1', 'links parent from optional conversation_parents table');
  assert.equal(cliChild.cliOrigin, true);
  assert.equal(restoreCommand(cliChild), '', 'CLI child sessions are not independently resumable');

  const appSession = agSessions.find((s) => s.id === 'app-parent-1');
  assert.equal(appSession.cliOrigin, false);
  assert.equal(restoreCommand(appSession), '');
  assert.equal(appSession.modelLabel, 'gemini-4-neon-high');
  assert.equal(appSession.compactionCount, 0);
  assert.deepEqual(appSession.tokens, { input: 1400, output: 300, cacheRead: 1000, cacheWrite: 0, total: 2700 });
  assert.equal(appSession.contextLoad.latest, 1600);

  const childSession = agSessions.find((s) => s.id === 'app-child-1');
  assert.equal(childSession.parentId, 'app-parent-1');
  assert.equal(childSession.cwd, subWorkspace);
  assert.equal(childSession.contextLoad.latest, null, 'partial usage (output_tokens only) keeps contextLoad unknown');
  assert.deepEqual(childSession.tokens, { input: null, output: 5, cacheRead: null, cacheWrite: 0, total: null });

  // Secondary CLI marker never flips an App-owned session to cliOrigin in its own workspace either.
  const siblingAdapter = createAntigravityAdapter({ appHome, cliHome });
  const siblingSessions = await siblingAdapter.list({ workspaceRoot: siblingWorkspace });
  const conflictInOwnWs = siblingSessions.find((s) => s.id === 'conflict-app-1');
  assert.ok(conflictInOwnWs);
  assert.equal(conflictInOwnWs.cliOrigin, false);
  assert.equal(restoreCommand(conflictInOwnWs), '');

  assert.equal(existsSync(join(cliHome, 'conversation_summaries.db-wal')), false);
  assert.equal(existsSync(join(cliHome, 'conversation_summaries.db-shm')), false);
  assert.ok(body.sessions.some((s) => s.source === 'pi' && s.id === 'pi-1'));
});

test('depth-only CLI child is browsable without a restore command or invented parent', async (t) => {
  const server = await startServer();
  t.after(() => server.close());

  const { status, body } = await getResponse(server, '/api/session?ref=antigravity:cli-depth-child');
  assert.equal(status, 200);
  assert.equal(body.parentId, null);
  assert.equal(body.parentSession, null);
  assert.equal(restoreCommand(body), '');
  assert.equal(body.contextLoad.latest, 0);
  assert.equal(body.tokens.total, 0);
});

test('unfinished planner replies stay visible but do not change context or lifetime usage', async (t) => {
  const server = await startServer();
  t.after(() => server.close());

  const { body } = await getResponse(server, '/api/session?ref=antigravity:cli-shared-1');
  assert.equal(body.contextLoad.latest, 650);
  assert.deepEqual(body.tokens, { input: 500, output: 50, cacheRead: 100, cacheWrite: 0, total: 650 });
  assert.ok(body.entries.some((entry) => entry.message?.content?.some((block) => block.text === 'Unfinished CLI answer')));
});

test('a completed planner reply without counts clears the previous context reading', async (t) => {
  const server = await startServer();
  t.after(() => server.close());

  const { body } = await getResponse(server, '/api/session?ref=antigravity:cli-child-1');
  assert.equal(body.contextLoad.latest, null);
});

test('detail normalizes entries, pairs GENERIC results, degrades unpaired GENERIC and bounded ERROR_MESSAGE, links conversation_parents, and skips malformed lines', async (t) => {
  const server = await startServer();
  t.after(() => server.close());

  const { status, body: detail } = await getResponse(server, `/api/session?ref=${encodeURIComponent('antigravity:app-parent-1')}`);
  assert.equal(status, 200);
  assert.equal(detail.userMessageCount, 1);
  assert.equal(detail.assistantMessageCount, 1);
  assert.equal(detail.toolMessageCount, 1);
  assert.equal(detail.toolCallCount, 1);
  assert.equal(detail.toolResultCount, 2);
  assert.deepEqual(detail.toolNames, ['read_file']);
  assert.equal(detail.topicAnchors.length, 1);

  const modelChanges = detail.activeEntries.filter((entry) => entry.type === 'model_change');
  assert.deepEqual(modelChanges.map((entry) => entry.modelLabel), ['gemini-4-hydrogen-high', 'gemini-4-neon-high']);

  const toolCall = detail.entries
    .flatMap((entry) => (entry.type === 'message' && Array.isArray(entry.message?.content) ? entry.message.content : []))
    .find((block) => block.type === 'toolCall');
  assert.equal(toolCall.arguments.path, '/tmp/example.txt');

  const pairedResult = detail.entries.find((entry) => entry.type === 'message' && entry.message?.role === 'toolResult');
  assert.equal(pairedResult.message.toolCallId, toolCall.id);
  assert.equal(pairedResult.message.isError, true);

  const unpairedGeneric = detail.entries.find((entry) => entry.type === 'generic_result');
  assert.ok(unpairedGeneric, 'unpaired GENERIC degrades to a visible generic_result entry');
  assert.match(unpairedGeneric.content, /Unpaired generic step output/);

  const errorEntry = detail.entries.find((entry) => entry.type === 'error');
  assert.ok(errorEntry, 'ERROR_MESSAGE produces a bounded visible error entry');
  assert.ok(errorEntry.error.length <= 4000);
  assert.match(errorEntry.error, /^Native failure:/);

  const cliChildDetail = await getResponse(server, `/api/session?ref=${encodeURIComponent('antigravity:cli-child-1')}`);
  assert.equal(cliChildDetail.status, 200);
  assert.equal(cliChildDetail.body.parentSession.path, 'antigravity:cli-shared-1');

  const cliParentDetail = await getResponse(server, `/api/session?ref=${encodeURIComponent('antigravity:cli-shared-1')}`);
  assert.equal(cliParentDetail.status, 200);
  assert.deepEqual(cliParentDetail.body.childSessions.map((c) => c.path), ['antigravity:cli-child-1']);
});

test('active WAL fixtures (with and without -shm) expose committed WAL rows without creating or modifying native sidecar files', async () => {
  const walLiveDir = join(baseTmp, 'wal-live');
  const walNoShmDir = join(baseTmp, 'wal-no-shm');
  await Promise.all([mkdir(walLiveDir, { recursive: true }), mkdir(walNoShmDir, { recursive: true })]);

  const liveDb = join(walLiveDir, 'conversation_summaries.db');
  const { DatabaseSync } = await import('node:sqlite');
  const writer = new DatabaseSync(liveDb);
  try {
    writer.exec(SCHEMA_SQL);
    writer.exec('PRAGMA wal_autocheckpoint = 0;');
    writer.exec(`
      INSERT INTO conversation_summaries VALUES
        ('wal-row-1', 'WAL committed row', 'WAL preview', 2, '2026-11-26 12:00:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-wal', '', '', 0, 'antigravity');
    `);
    assert.equal(existsSync(`${liveDb}-wal`), true);
    assert.equal(existsSync(`${liveDb}-shm`), true);

    // 1. Live WAL with active writer (-wal and -shm present) sees committed WAL row without mutating native dir.
    const liveFilesBefore = (await readdir(walLiveDir)).sort();
    const liveRows = await queryAntigravityDb(liveDb, 'SELECT conversation_id FROM conversation_summaries');
    assert.deepEqual(liveRows.map((r) => r.conversation_id), ['wal-row-1']);
    assert.deepEqual((await readdir(walLiveDir)).sort(), liveFilesBefore);

    // 2. Nonempty WAL without -shm: must still see WAL-only row AND must NOT create -shm in native dir.
    const noShmDb = join(walNoShmDir, 'conversation_summaries.db');
    await copyFile(liveDb, noShmDb);
    await copyFile(`${liveDb}-wal`, `${noShmDb}-wal`);
    assert.equal(existsSync(`${noShmDb}-shm`), false);
    const dbMtimeBefore = (await stat(noShmDb)).mtimeMs;
    const walMtimeBefore = (await stat(`${noShmDb}-wal`)).mtimeMs;

    const noShmRows = await queryAntigravityDb(noShmDb, 'SELECT conversation_id FROM conversation_summaries');
    assert.deepEqual(noShmRows.map((r) => r.conversation_id), ['wal-row-1']);
    assert.equal(existsSync(`${noShmDb}-shm`), false, 'must never create -shm in native directory');
    assert.equal((await stat(noShmDb)).mtimeMs, dbMtimeBefore);
    assert.equal((await stat(`${noShmDb}-wal`)).mtimeMs, walMtimeBefore);
  } finally {
    writer.close();
  }
});

test('rejects unsafe refs, isolates out-of-workspace sessions, and fails soft on missing/corrupt roots', async (t) => {
  const server = await startServer();
  t.after(() => server.close());

  const badRef = await getResponse(server, `/api/session?ref=${encodeURIComponent('antigravity:../../etc/passwd')}`);
  assert.equal(badRef.status, 400);

  const conflictRef = await getResponse(server, `/api/session?ref=${encodeURIComponent('antigravity:conflict-app-1')}`);
  assert.equal(conflictRef.status, 500);
  assert.match(conflictRef.body.error, /not found/i);

  const missing = createAntigravityAdapter({
    appHome: join(baseTmp, 'does-not-exist-app'),
    cliHome: join(baseTmp, 'does-not-exist-cli'),
  });
  assert.deepEqual(await missing.list({ workspaceRoot }), []);

  // Corrupt DB fails soft without breaking Pi when run through server.mjs.
  const corruptHome = join(baseTmp, 'corrupt-ag');
  await mkdir(corruptHome, { recursive: true });
  await writeFile(join(corruptHome, 'conversation_summaries.db'), 'not a sqlite database', 'utf8');
  const script = `
    import { createServer } from 'node:http';
    import { createSessionBrowserHandler } from './server.mjs';
    const handler = createSessionBrowserHandler();
    const server = createServer(async (req, res) => { if (!(await handler(req, res))) { res.statusCode = 404; res.end(); } });
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const listRes = await fetch('http://127.0.0.1:' + port + '/api/sessions');
    const listBody = await listRes.json();
    server.close();
    console.log(JSON.stringify({ status: listRes.status, sources: listBody.sessions.map(s => s.source), sourceErrors: listBody.sourceErrors }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      SESSION_SOURCES: 'pi,antigravity',
      ANTIGRAVITY_HOME: corruptHome,
      ANTIGRAVITY_CLI_HOME: join(baseTmp, 'does-not-exist-cli'),
      PI_SESSION_ROOT: piRoot,
      WORKSPACE_ROOT: workspaceRoot,
      SESSION_BROWSER_METADATA: join(baseTmp, 'corrupt-meta.json'),
    },
  });
  const result = JSON.parse(stdout.trim());
  assert.equal(result.status, 200);
  assert.deepEqual(result.sources, ['pi']);
  assert.equal(result.sourceErrors.length, 1);
  assert.equal(result.sourceErrors[0].source, 'antigravity');
  assert.doesNotMatch(result.sourceErrors[0].error, /OpenCode/);
});

test('when antigravity is disabled in SESSION_SOURCES, detail and metadata endpoints reject antigravity refs without reading native stores', async () => {
  const script = `
    import { createServer } from 'node:http';
    import { createSessionBrowserHandler } from './server.mjs';
    const handler = createSessionBrowserHandler();
    const server = createServer(async (req, res) => { if (!(await handler(req, res))) { res.statusCode = 404; res.end(); } });
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const listRes = await fetch('http://127.0.0.1:' + port + '/api/sessions');
    const listBody = await listRes.json();
    const detailRes = await fetch('http://127.0.0.1:' + port + '/api/session?ref=' + encodeURIComponent('antigravity:app-parent-1'));
    const metaRes = await fetch('http://127.0.0.1:' + port + '/api/metadata', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'antigravity:app-parent-1', bookmarked: true }),
    });
    server.close();
    console.log(JSON.stringify({
      sources: listBody.sessions.map(s => s.source),
      detailStatus: detailRes.status,
      metaStatus: metaRes.status,
    }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      SESSION_SOURCES: 'pi',
      ANTIGRAVITY_HOME: appHome,
      ANTIGRAVITY_CLI_HOME: cliHome,
      PI_SESSION_ROOT: piRoot,
      WORKSPACE_ROOT: workspaceRoot,
      SESSION_BROWSER_METADATA: join(baseTmp, 'disabled-meta.json'),
    },
  });
  const result = JSON.parse(stdout.trim());
  assert.deepEqual(result.sources, ['pi']);
  assert.equal(result.detailStatus, 400);
  assert.equal(result.metaStatus, 400);
});

test('missing or unreadable owner index omits unverified transcripts while keeping verified sessions visible and warning on unreadable index', async () => {
  const partialApp = join(baseTmp, 'partial-app');
  const missingCliDb = join(baseTmp, 'partial-cli-missing-db');
  const corruptCliDb = join(baseTmp, 'partial-cli-corrupt-db');
  await Promise.all([
    mkdir(partialApp, { recursive: true }),
    mkdir(missingCliDb, { recursive: true }),
    mkdir(corruptCliDb, { recursive: true }),
  ]);

  // Healthy App DB owns app-ok-1 and also cross-indexes CLI-owned transcripts.
  initDb(join(partialApp, 'conversation_summaries.db'), `
    INSERT INTO conversation_summaries VALUES
      ('app-ok-1', 'Verified App session', 'App preview', 2, '2026-11-26 10:00:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-1', '', '', 0, 'antigravity'),
      ('cli-no-db-1', '', 'Cross-indexed CLI session', 2, '2026-11-26 10:05:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'default-cli-project', '', '', 0, 'antigravity'),
      ('cli-corrupt-db-1', '', 'Cross-indexed CLI session', 2, '2026-11-26 10:06:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'default-cli-project', '', '', 0, 'antigravity');
  `);
  await writeTranscript(partialApp, 'app-ok-1', [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T10:00:00Z', content: 'Verified app prompt' },
  ]);
  await writeTranscript(missingCliDb, 'cli-no-db-1', [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T10:05:00Z', content: 'CLI prompt without CLI DB' },
  ]);
  await writeTranscript(corruptCliDb, 'cli-corrupt-db-1', [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T10:06:00Z', content: 'CLI prompt with corrupt CLI DB' },
  ]);
  await writeFile(join(corruptCliDb, 'conversation_summaries.db'), 'corrupt sqlite bytes', 'utf8');

  // 1. Missing owner DB: verified App session loads, unverified CLI session excluded, no false error.
  const missingOwnerAdapter = createAntigravityAdapter({ appHome: partialApp, cliHome: missingCliDb });
  const missingResult = await missingOwnerAdapter.listWithDiagnostics({ workspaceRoot });
  assert.deepEqual(missingResult.sessions.map((s) => s.id), ['app-ok-1']);
  assert.deepEqual(missingResult.warnings, []);
  await assert.rejects(() => missingOwnerAdapter.load({ workspaceRoot }, 'antigravity:cli-no-db-1'), /not found/i);

  // 2. Unreadable owner DB through server.mjs: verified App session stays visible, unverified CLI session omitted,
  // and one source-level warning is emitted in sourceErrors.
  const script = `
    import { createServer } from 'node:http';
    import { createSessionBrowserHandler } from './server.mjs';
    const handler = createSessionBrowserHandler();
    const server = createServer(async (req, res) => { if (!(await handler(req, res))) { res.statusCode = 404; res.end(); } });
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const listRes = await fetch('http://127.0.0.1:' + port + '/api/sessions');
    const listBody = await listRes.json();
    const unverifiedRes = await fetch('http://127.0.0.1:' + port + '/api/session?ref=' + encodeURIComponent('antigravity:cli-corrupt-db-1'));
    server.close();
    console.log(JSON.stringify({
      status: listRes.status,
      ids: listBody.sessions.map(s => s.id),
      sourceErrors: listBody.sourceErrors,
      unverifiedStatus: unverifiedRes.status,
    }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      SESSION_SOURCES: '', // Exercise the default list without touching real native stores.
      SESSION_ROOT: join(baseTmp, 'no-pi'),
      OPENCODE_DB: join(baseTmp, 'no-opencode.db'),
      CODEX_SESSION_ROOT: join(baseTmp, 'no-codex'),
      CLAUDE_PROJECTS_ROOT: join(baseTmp, 'no-claude'),
      ANTIGRAVITY_HOME: partialApp,
      ANTIGRAVITY_CLI_HOME: corruptCliDb,
      WORKSPACE_ROOT: workspaceRoot,
      SESSION_BROWSER_METADATA: join(baseTmp, 'partial-corrupt-meta.json'),
    },
  });
  const result = JSON.parse(stdout.trim());
  assert.equal(result.status, 200);
  assert.deepEqual(result.ids, ['app-ok-1']);
  assert.equal(result.unverifiedStatus, 500);
  const antigravityWarnings = result.sourceErrors.filter(({ source }) => source === 'antigravity');
  assert.equal(antigravityWarnings.length, 1);
  assert.match(antigravityWarnings[0].error, /Some Antigravity sessions may be missing/i);
});

test('records completed Antigravity CHECKPOINT compactions without distorting token stats and refreshes on append', async () => {
  const compactApp = join(baseTmp, 'compact-app');
  await mkdir(compactApp, { recursive: true });
  initDb(join(compactApp, 'conversation_summaries.db'), `
    INSERT INTO conversation_summaries VALUES
      ('app-compact-1', 'Compacted IDE session', 'Preview', 6, '2026-11-26 16:00:00.000000+00:00', ${sqlQuote(JSON.stringify([wsUri]))}, 'CASCADE_RUN_STATUS_IDLE', '', 'proj-1', '', '', 0, 'antigravity');
  `);

  const baseSteps = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T15:50:00Z', content: 'Start work' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-11-26T15:51:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 296000,
      output_tokens: 934,
      content: 'Before compaction.',
    },
  ];
  await writeTranscript(compactApp, 'app-compact-1', baseSteps);

  const adapter = createAntigravityAdapter({
    appHome: compactApp,
    cliHome: join(baseTmp, 'no-compact-cli'),
    summaryCache: createSummaryCache(),
  });

  const beforeList = await adapter.list({ workspaceRoot });
  assert.equal(beforeList[0].compactionCount, 0);
  assert.equal(beforeList[0].contextLoad.latest, 297934);

  // Append a completed CHECKPOINT, a failed CHECKPOINT (ignored), a missing-status CHECKPOINT (ignored),
  // a partial-usage CHECKPOINT, and a post-compaction reply.
  await writeTranscript(compactApp, 'app-compact-1', [
    ...baseSteps,
    { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-26T15:56:40Z', content: '/compact focus on stage 2' },
    {
      step_index: 3,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: '2026-11-26T15:56:47Z',
      input_tokens: 2143,
      cache_read_tokens: 296922,
      output_tokens: 5212,
      content: '# Resuming from a compaction\nSummary body.',
    },
    {
      step_index: 4,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'ERROR',
      created_at: '2026-11-26T15:56:50Z',
      input_tokens: 500,
      cache_read_tokens: 500,
      output_tokens: 10,
      content: 'Failed compaction should not count',
    },
    {
      step_index: 5,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      created_at: '2026-11-26T15:56:55Z',
      content: 'Missing-status checkpoint should not count',
    },
    {
      step_index: 6,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: '2026-11-26T15:57:00Z',
      input_tokens: 100,
      content: 'Partial-usage checkpoint',
    },
    {
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-11-26T15:57:36Z',
      model: 'gemini-4-neon-high',
      input_tokens: 19086,
      cache_read_tokens: 0,
      output_tokens: 880,
      content: 'Resumed after compaction.',
    },
  ]);

  const afterList = await adapter.list({ workspaceRoot });
  assert.equal(afterList[0].compactionCount, 2);
  assert.deepEqual(afterList[0].tokens, { input: 20086, output: 1814, cacheRead: 296000, cacheWrite: 0, total: 317900 });
  assert.equal(afterList[0].contextLoad.latest, 19966);

  const detail = await adapter.load({ workspaceRoot }, 'antigravity:app-compact-1');
  assert.equal(detail.compactionCount, 2);
  assert.deepEqual(detail.tokens, afterList[0].tokens);
  assert.equal(detail.contextLoad.latest, 19966);

  const compactions = detail.activeEntries.filter((entry) => entry.type === 'compaction');
  assert.equal(compactions.length, 2);
  assert.equal(compactions[0].id, 'ag-step-3');
  assert.equal(compactions[0].timestamp, '2026-11-26T15:56:47.000Z');
  assert.equal(compactions[0].tokensBefore, 299065);
  assert.equal(compactions[0].summaryTokens, 5212);
  assert.equal(compactions[0].summary, '# Resuming from a compaction\nSummary body.');
  assert.equal(compactions[1].id, 'ag-step-6');
  assert.equal(compactions[1].tokensBefore, undefined);
  assert.equal(compactions[1].summaryTokens, undefined);
  assert.equal(compactions[1].summary, 'Partial-usage checkpoint');
});

test.after(async () => {
  await rm(baseTmp, { recursive: true, force: true });
});
