import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeWorkspaceUris, isSafeAntigravityId, querySnapshotDb, withReadOnlyDbSnapshot } from '../shared-web/antigravity-store.mjs';
import { attributeWorkspace } from './workspace-scope.mjs';

const MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
const token = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

async function index(root) {
  const db = join(root, 'conversation_summaries.db');
  try { await stat(db); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return withReadOnlyDbSnapshot(db, async (path, opts) => {
    const rows = await querySnapshotDb(path, 'SELECT conversation_id,workspace_uris,parent_conversation_id,nesting_depth,last_modified_time FROM conversation_summaries', opts);
    const hasParents = await querySnapshotDb(path, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_parents'", opts);
    const parents = hasParents.length ? await querySnapshotDb(path, "SELECT conversation_id FROM conversation_parents WHERE parent_id != ''", opts) : [];
    const children = new Set(parents.map(r => r.conversation_id));
    return rows.map(row => ({ ...row, child: !!row.parent_conversation_id || row.nesting_depth > 0 || children.has(row.conversation_id) }));
  });
}

function workspaceFor(row, scopes) {
  const matches = new Set(decodeWorkspaceUris(row.workspace_uris).map(uri => attributeWorkspace(uri, scopes)).filter(Boolean));
  return scopes.workspaces.find(w => matches.has(w.id))?.id || (matches.has(scopes.catchAllId) ? scopes.catchAllId : null);
}

async function discover(roots, scopes, warn) {
  const indices = await Promise.all(roots.map(async root => {
    try { return new Map((await index(root)).map(row => [row.conversation_id, row])); }
    catch { warn('An Antigravity index could not be read'); return new Map(); }
  }));
  const result = [];
  for (const id of new Set(indices.flatMap(rows => [...rows.keys()]))) {
    if (!isSafeAntigravityId(id) || !indices.some(rows => rows.has(id) && workspaceFor(rows.get(id), scopes))) continue;
    const owners = [];
    try {
      for (const [i, root] of roots.entries()) {
        const path = join(root, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
        try { owners.push({ row: indices[i].get(id), path, info: await stat(path) }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (owners.length !== 1) { if (owners.length) warn('Ambiguous transcript ownership excluded'); continue; }
      const { row, path, info } = owners[0];
      const workspaceId = row && workspaceFor(row, scopes);
      if (!workspaceId) continue;
      if (row.child) { warn('Subagent usage excluded: independent accounting is not verified'); continue; }
      if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) throw new Error();
      result.push({ id, workspaceId, path, info, updated: Date.parse(row.last_modified_time) || info.mtimeMs });
    } catch { warn('An Antigravity transcript could not be inspected'); }
  }
  return result.sort((a,b) => b.updated - a.updated || a.id.localeCompare(b.id));
}

// Project only native accounting fields; never cache prompts, tool calls or thinking text.
function parseUsage(text) {
  const requests = new Map(), prompts = new Set(), checkpoints = new Set(), warnings = new Set();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let s;
    try { s = JSON.parse(line); } catch { warnings.add('Malformed transcript rows skipped'); continue; }
    const n = token(s?.step_index);
    if (s?.type === 'USER_INPUT' && n != null) prompts.add(n);
    if (s?.type === 'CHECKPOINT') {
      if (s.status === 'DONE' && n != null) checkpoints.add(n);
      continue;
    }
    if (s?.type !== 'PLANNER_RESPONSE') {
      if ([s?.input_tokens, s?.output_tokens, s?.cache_read_tokens].some(v => token(v) != null)) warnings.add('Usage on unsupported event types excluded');
      continue;
    }
    const tokens = { input: token(s.input_tokens), output: token(s.output_tokens), cacheRead: token(s.cache_read_tokens), cacheWrite: null };
    if (n == null || s.status !== 'DONE' || !Object.values(tokens).some(v => v != null)) {
      warnings.add('Planner steps without a completed, identified usage record were skipped'); continue;
    }
    const dated = typeof s.created_at === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(s.created_at) && !s.created_at.startsWith('0001-');
    const time = dated ? Date.parse(s.created_at) : NaN;
    if (!Number.isFinite(time)) { warnings.add('Undated planner usage skipped'); continue; }
    const request = { n, timestamp: new Date(time).toISOString(), model: typeof s.model === 'string' ? s.model.trim() || null : null, tokens };
    if (!requests.has(n)) requests.set(n, request);
    else if (JSON.stringify(requests.get(n)) !== JSON.stringify(request)) {
      requests.set(n, null); warnings.add('Conflicting completed usage for one step excluded');
    }
  }
  const anchors = [...prompts].sort((a,b) => a-b);
  let pos = 0;
  const steps = [...requests.values()].filter(Boolean).sort((a,b) => a.n-b.n);
  for (const step of steps) {
    while (pos < anchors.length && anchors[pos] < step.n) pos++;
    step.sessionTopicId = pos ? `ag-step-${anchors[pos-1]}` : null;
  }
  return { steps, excludedCompactions: checkpoints.size, warnings: [...warnings] };
}

export async function readAntigravityRecords({ roots, scopes, limit, deriveFile, buildRecord, pricing, warn }) {
  const sessions = await discover([...new Set(roots)], scopes, warn);
  const records = [];
  for (const { id, workspaceId, path, info } of sessions.slice(0, limit ?? sessions.length)) {
    try {
      const shard = await deriveFile({ source: 'antigravity', path, changeSignal: `${info.mtimeMs}:${info.size}:${workspaceId}`,
        derive: async () => [parseUsage(await readFile(path, 'utf8'))], nativeIdOf: () => null, restoreNativeId: () => {} });
      const [{ steps, excludedCompactions, warnings }] = shard.records;
      warnings.forEach(warn);
      for (const { n, model, tokens, timestamp, sessionTopicId } of steps) {
        const record = buildRecord({ source: 'antigravity', workspaceId, sessionId: id, messageId: `ag-step-${n}`,
          sessionRef: `antigravity:${id}`, sessionBrowserPath: `antigravity:${id}`, sessionTopicId,
          timestamp, provider: null, model, modelLabel: model, tokens, recordedCost: null, pricing,
          omittedTokenWarnings: ['cacheWrite'], rawFieldRefs: { model: 'PLANNER_RESPONSE.model', tokens: 'PLANNER_RESPONSE.{input_tokens,cache_read_tokens,output_tokens}', cost: 'not recorded' },
          calculationMethod: 'One completed planner request per native step. Input excludes cache reads. API-equivalent estimate of recorded usage only; inclusion of all thinking in native output is unverified.' });
        if (excludedCompactions) record.provenance.sessionExcludedCompactions = excludedCompactions;
        records.push(record);
      }
    } catch { warn('An Antigravity session could not be analyzed'); }
  }
  return records;
}

export function antigravityPrice(pricing, model, timestamp) {
  const day = timestamp.slice(0,10);
  const official = pricing.antigravity.models.find(r => (model === r.model || r.levels.some(l => model === `${r.model}-${l}`))
    && (!r.effectiveDate || day >= r.effectiveDate) && (!r.before || day < r.before));
  const local = name => name && pricing.models.find(r => r.source === 'local-override' && [r.model, ...(r.aliases || [])].includes(name));
  const override = local(model) || local(official?.model);
  if (override) return { ...override, alias: override.model };
  return official ? { ...official, alias: official.model, source: 'google-standard-api', notes: pricing.antigravity.notes } : null;
}
