import { copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { exists } from '../shared-web/http.mjs';
import { formatSessionRef, isSourceRef, parseSessionRef } from './session-ref.mjs';
import { isUnderRoot } from './workspace-paths.mjs';

const execFileAsync = promisify(execFile);
const PREFERRED_CONTEXT_CEILING = 200_000;
const MAX_DB_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const MAX_ERROR_CHARS = 4_000;
const MAX_GENERIC_RESULT_CHARS = 16_000;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const SUMMARY_QUERY = `
  SELECT conversation_id, title, preview, step_count, last_modified_time,
         workspace_uris, source, parent_conversation_id, nesting_depth, app_data_dir
  FROM conversation_summaries
  ORDER BY last_modified_time DESC
`;

const PARENTS_QUERY = `SELECT conversation_id, parent_id FROM conversation_parents`;

export function antigravityRef(id) {
  return formatSessionRef('antigravity', id);
}

export function isAntigravityRef(ref) {
  return isSourceRef(ref, 'antigravity');
}

export function isSafeAntigravityId(id) {
  return typeof id === 'string' && SAFE_CONVERSATION_ID.test(id) && !id.includes('..');
}

export function isZeroTimestamp(value) {
  if (!value || typeof value !== 'string') return true;
  return value.trim().startsWith('0001-01-01');
}

export function normalizeTimestamp(value) {
  if (!value || typeof value !== 'string' || isZeroTimestamp(value)) return undefined;
  const trimmed = value.trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? trimmed.replace(' ', 'T').replace(/\+00:00$/, 'Z')
    : trimmed;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function decodeWorkspaceUris(raw) {
  if (!raw) return [];
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const paths = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.startsWith('file://')) continue;
    try { paths.push(fileURLToPath(item)); } catch { /* ignore malformed URI */ }
  }
  return paths;
}

function pickWorkspaceCwd(uris, workspaceRoot) {
  const matches = uris.filter((candidate) => isUnderRoot(candidate, workspaceRoot));
  if (!matches.length) return '';
  return matches.sort((a, b) => b.length - a.length)[0];
}

function truncate(text, max = 220) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function boundText(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function sqliteImmutableUri(dbPath) {
  return `file:${encodeURI(dbPath).replace(/\?/g, '%3F').replace(/#/g, '%23')}?mode=ro&immutable=1`;
}

async function querySnapshotDb(snapPath, sql, { timeoutMs = 5000, hasWal = false } = {}) {
  const execOpts = { maxBuffer: 50 * 1024 * 1024, timeout: timeoutMs };
  try {
    const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-json', snapPath, sql], execOpts);
    return stdout.trim() ? JSON.parse(stdout) : [];
  } catch (error) {
    const message = String(error?.stderr || error?.message || '');
    if (!hasWal && message.includes('unable to open database file')) {
      const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-json', sqliteImmutableUri(snapPath), sql], execOpts);
      return stdout.trim() ? JSON.parse(stdout) : [];
    }
    throw error;
  }
}

// Copy the SQLite DB (and optional -wal) into an ephemeral temp dir so sqlite3 never
// creates or modifies -shm/-wal sidecar files inside native Antigravity roots.
async function withReadOnlyDbSnapshot(dbPath, run) {
  const dbStat = await stat(dbPath);
  if (dbStat.size > MAX_DB_SNAPSHOT_BYTES) throw new Error('Antigravity database exceeds snapshot size limit');
  const tmpDir = await mkdtemp(join(tmpdir(), 'ag-db-'));
  const snapPath = join(tmpDir, 'conversation_summaries.db');
  try {
    await copyFile(dbPath, snapPath);
    let hasWal = false;
    try {
      const walPath = `${dbPath}-wal`;
      const walStat = await stat(walPath);
      if (walStat.size > MAX_DB_SNAPSHOT_BYTES) throw new Error('Antigravity WAL exceeds snapshot size limit');
      await copyFile(walPath, `${snapPath}-wal`);
      hasWal = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return await run(snapPath, { hasWal });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function queryAntigravityDb(dbPath, sql, { timeoutMs = 5000 } = {}) {
  return withReadOnlyDbSnapshot(dbPath, (snapPath, { hasWal }) =>
    querySnapshotDb(snapPath, sql, { timeoutMs, hasWal }),
  );
}

function normalizeToolArguments(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  if (typeof args.Path === 'string' && !args.path) return { ...args, path: args.Path };
  return args;
}

function genericResultText(step) {
  if (typeof step.content === 'string' && step.content.trim()) return step.content;
  if (Array.isArray(step.media) && step.media.length) {
    return step.media.map((item) => item?.uri || item?.mime_type || 'media').join('\n');
  }
  return '';
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseJsonlFailSoft(content) {
  const rows = [];
  for (const line of String(content || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed);
    } catch { /* skip malformed line */ }
  }
  return rows;
}

export function parseAntigravityTranscript(content) {
  const steps = parseJsonlFailSoft(content);
  const entries = [];
  const pendingToolCallIds = [];
  const toolNames = new Set();
  const contextLoad = { latest: null, preferredCeiling: PREFERRED_CONTEXT_CEILING };
  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  let sawInput = false;
  let sawOutput = false;
  let sawCacheRead = false;
  let hasPartialUsage = false;
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let assistantRawMessageCount = 0;
  let toolMessageCount = 0;
  let toolResultCount = 0;
  let toolCallCount = 0;
  let compactionCount = 0;
  let firstPrompt = '';
  let latestModel = '';
  let previousModel = '';
  let firstTimestamp;
  let lastTimestamp;

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const stepId = step.step_index ?? index;
    const timestamp = normalizeTimestamp(step.created_at);
    if (timestamp) {
      if (!firstTimestamp || timestamp < firstTimestamp) firstTimestamp = timestamp;
      if (!lastTimestamp || timestamp > lastTimestamp) lastTimestamp = timestamp;
    }

    if (step.type === 'USER_INPUT') {
      const text = typeof step.content === 'string' ? step.content : '';
      userMessageCount += 1;
      if (!firstPrompt && text.trim()) firstPrompt = truncate(text);
      entries.push({
        id: `ag-step-${stepId}`,
        type: 'message',
        timestamp,
        source: 'antigravity',
        message: { role: 'user', content: [{ type: 'text', text }] },
      });
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const model = typeof step.model === 'string' ? step.model.trim() : '';
      if (model) {
        latestModel = model;
        if (model !== previousModel) {
          entries.push({
            id: `ag-model-${stepId}`,
            type: 'model_change',
            timestamp,
            source: 'antigravity',
            provider: '',
            modelId: model,
            modelLabel: model,
            synthetic: true,
          });
          previousModel = model;
        }
      }

      const blocks = [];
      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        blocks.push({ type: 'thinking', thinking: step.thinking });
      }
      const text = typeof step.content === 'string' ? step.content : '';
      if (text.trim()) blocks.push({ type: 'text', text });

      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      for (let callIdx = 0; callIdx < calls.length; callIdx += 1) {
        const call = calls[callIdx];
        if (!call || typeof call !== 'object') continue;
        const callId = `ag-call-${stepId}-${callIdx}`;
        const name = typeof call.name === 'string' && call.name.trim() ? call.name.trim() : 'tool';
        pendingToolCallIds.push(callId);
        toolCallCount += 1;
        toolNames.add(name);
        blocks.push({
          type: 'toolCall',
          id: callId,
          name,
          arguments: normalizeToolArguments(call.args),
          result: '',
        });
      }

      const input = nonNegativeNumber(step.input_tokens);
      const output = nonNegativeNumber(step.output_tokens);
      const cacheRead = nonNegativeNumber(step.cache_read_tokens);
      let usage;
      if (input !== null || output !== null || cacheRead !== null) {
        usage = {
          ...(input !== null ? { input } : {}),
          ...(output !== null ? { output } : {}),
          ...(cacheRead !== null ? { cacheRead } : {}),
        };
        if (input !== null) { sumInput += input; sawInput = true; }
        if (output !== null) { sumOutput += output; sawOutput = true; }
        if (cacheRead !== null) { sumCacheRead += cacheRead; sawCacheRead = true; }
        if (input !== null && output !== null && cacheRead !== null) {
          contextLoad.latest = input + output + cacheRead;
        } else {
          hasPartialUsage = true;
          contextLoad.latest = null;
        }
      }

      assistantRawMessageCount += 1;
      if (text.trim()) assistantMessageCount += 1;
      else toolMessageCount += 1;

      entries.push({
        id: `ag-step-${stepId}`,
        type: 'message',
        timestamp,
        source: 'antigravity',
        message: { role: 'assistant', model, content: blocks, ...(usage ? { usage } : {}) },
      });
      continue;
    }

    if (step.type === 'GENERIC') {
      toolResultCount += 1;
      const resultText = genericResultText(step);
      if (pendingToolCallIds.length > 0) {
        const toolCallId = pendingToolCallIds.shift();
        entries.push({
          id: `ag-step-${stepId}`,
          type: 'message',
          timestamp,
          source: 'antigravity',
          message: {
            role: 'toolResult',
            toolCallId,
            isError: step.status === 'ERROR',
            content: [{ type: 'text', text: resultText }],
          },
        });
      } else {
        entries.push({
          id: `ag-step-${stepId}`,
          type: 'generic_result',
          timestamp,
          source: 'antigravity',
          isError: step.status === 'ERROR',
          content: boundText(resultText, MAX_GENERIC_RESULT_CHARS),
        });
      }
      continue;
    }

    if (step.type === 'CHECKPOINT') {
      if (step.status !== 'DONE') continue;
      compactionCount += 1;
      const input = nonNegativeNumber(step.input_tokens);
      const cacheRead = nonNegativeNumber(step.cache_read_tokens);
      const tokensBefore = input !== null && cacheRead !== null ? input + cacheRead : null;
      entries.push({
        id: `ag-step-${stepId}`,
        type: 'compaction',
        timestamp,
        source: 'antigravity',
        summary: typeof step.content === 'string' ? step.content : '',
        ...(tokensBefore !== null ? { tokensBefore } : {}),
      });
      continue;
    }

    if (step.type === 'ERROR_MESSAGE') {
      const errorText = typeof step.error === 'string' && step.error.trim()
        ? step.error.trim()
        : typeof step.content === 'string' && step.content.trim()
          ? step.content.trim()
          : '';
      if (errorText) {
        entries.push({
          id: `ag-step-${stepId}`,
          type: 'error',
          timestamp,
          source: 'antigravity',
          error: boundText(errorText, MAX_ERROR_CHARS),
        });
      }
    }
  }

  const sawAnyUsage = sawInput || sawOutput || sawCacheRead;
  const completeTotals = sawAnyUsage && !hasPartialUsage && sawInput && sawOutput && sawCacheRead;
  const tokens = sawAnyUsage
    ? {
        input: sawInput ? sumInput : null,
        output: sawOutput ? sumOutput : null,
        cacheRead: sawCacheRead ? sumCacheRead : null,
        cacheWrite: 0,
        total: completeTotals ? sumInput + sumOutput + sumCacheRead : null,
      }
    : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

  const topicAnchors = entries
    .filter((entry) => entry.type === 'message' && entry.message?.role === 'user')
    .map((entry, index) => ({
      id: entry.id,
      timestamp: entry.timestamp,
      title: truncate(entry.message.content?.[0]?.text, 80) || `User prompt ${index + 1}`,
      depth: index === 0 ? 'first-prompt' : 'user-prompt',
    }));

  return {
    entries,
    activeEntries: entries,
    topicAnchors,
    stats: {
      firstPrompt,
      firstTimestamp,
      lastTimestamp,
      latestModel,
      messageCount: userMessageCount + assistantRawMessageCount,
      compactionCount,
      userMessageCount,
      assistantMessageCount,
      assistantRawMessageCount,
      toolMessageCount,
      toolResultCount,
      toolCallCount,
      toolNames: Array.from(toolNames).sort(),
      tokens,
      contextLoad,
    },
  };
}

function transcriptFullPath(rootDir, conversationId) {
  return join(rootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function pickNewestTimestamp(...candidates) {
  const valid = candidates.map(normalizeTimestamp).filter(Boolean);
  if (!valid.length) return undefined;
  return valid.sort((a, b) => new Date(b) - new Date(a))[0];
}

async function readRootIndex(rootDir, kind, timeoutMs) {
  const dbPath = join(rootDir, 'conversation_summaries.db');
  if (!(await exists(dbPath))) return { present: false, kind, rootDir, rows: [], parents: new Map() };
  return withReadOnlyDbSnapshot(dbPath, async (snapPath, { hasWal }) => {
    const rows = await querySnapshotDb(snapPath, SUMMARY_QUERY, { timeoutMs, hasWal });
    const parents = new Map();
    try {
      const parentRows = await querySnapshotDb(snapPath, PARENTS_QUERY, { timeoutMs, hasWal });
      for (const row of parentRows) {
        if (row?.conversation_id && row?.parent_id) parents.set(String(row.conversation_id), String(row.parent_id));
      }
    } catch { /* conversation_parents is optional */ }
    return { present: true, kind, rootDir, rows, parents };
  });
}

function buildSummaryFromRecord(record, parsedStats) {
  const updatedAt = pickNewestTimestamp(parsedStats.lastTimestamp, record.lastModifiedTime);
  const createdAt = parsedStats.firstTimestamp || updatedAt;
  const model = parsedStats.latestModel || '';
  return {
    id: record.id,
    source: 'antigravity',
    path: antigravityRef(record.id),
    parentId: record.parentId || null,
    cliOrigin: record.cliOrigin,
    cwd: record.cwd,
    name: record.title || '',
    modelLabel: model,
    model: { source: 'antigravity', provider: '', model, variant: '' },
    firstPrompt: parsedStats.firstPrompt || truncate(record.preview),
    createdAt,
    updatedAt,
    leafId: null,
    messageCount: parsedStats.messageCount,
    compactionCount: parsedStats.compactionCount,
    userMessageCount: parsedStats.userMessageCount,
    assistantMessageCount: parsedStats.assistantMessageCount,
    assistantRawMessageCount: parsedStats.assistantRawMessageCount,
    toolMessageCount: parsedStats.toolMessageCount,
    toolResultCount: parsedStats.toolResultCount,
    toolCallCount: parsedStats.toolCallCount,
    toolNames: parsedStats.toolNames,
    tokens: parsedStats.tokens,
    contextLoad: parsedStats.contextLoad,
  };
}

export function createAntigravityAdapter({ appHome, cliHome, timeoutMs = 5000, summaryCache }) {
  const roots = [
    ...(cliHome ? [{ kind: 'cli', dir: cliHome }] : []),
    ...(appHome ? [{ kind: 'app', dir: appHome }] : []),
  ];

  async function loadMergedIndex(workspaceRoot) {
    const settled = await Promise.allSettled(roots.map((root) => readRootIndex(root.dir, root.kind, timeoutMs)));
    const loaded = [];
    const errors = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') loaded.push(result.value);
      else errors.push(result.reason);
    }
    const presentKinds = new Set(loaded.filter((item) => item.present).map((item) => item.kind));
    if (presentKinds.size === 0 && errors.length > 0) throw errors[0];

    const byId = new Map();
    for (const index of loaded) {
      if (!index.present) continue;
      for (const row of index.rows) {
        const id = typeof row?.conversation_id === 'string' ? row.conversation_id.trim() : '';
        if (!isSafeAntigravityId(id)) continue;
        if (!byId.has(id)) byId.set(id, []);
        byId.get(id).push({
          row,
          kind: index.kind,
          rootDir: index.rootDir,
          parentFromTable: index.parents.get(id) || '',
        });
      }
    }

    const records = new Map();
    await Promise.all(Array.from(byId.entries()).map(async ([id, entries]) => {
      // Authoritative owner is the sole root containing brain/<id>/.system_generated/logs/transcript_full.jsonl.
      const owners = [];
      for (const root of roots) {
        const candidate = transcriptFullPath(root.dir, id);
        if (await exists(candidate)) {
          owners.push({ kind: root.kind, rootDir: root.dir, transcriptPath: candidate });
        }
      }
      if (owners.length !== 1) return;
      const owner = owners[0];

      const ownerEntry = entries.find((entry) => entry.kind === owner.kind);
      // Require an authoritative owner index row; never accept workspace membership from a secondary DB.
      if (!ownerEntry) return;
      const authoritative = ownerEntry;

      const cwd = pickWorkspaceCwd(decodeWorkspaceUris(authoritative.row.workspace_uris), workspaceRoot);
      if (!cwd) return;

      const secondary = entries.filter((entry) => entry !== authoritative && pickWorkspaceCwd(decodeWorkspaceUris(entry.row.workspace_uris), workspaceRoot) === cwd);
      const title = String(authoritative.row.title || '').trim()
        || secondary.map((entry) => String(entry.row.title || '').trim()).find(Boolean)
        || '';
      const preview = String(authoritative.row.preview || '').trim()
        || secondary.map((entry) => String(entry.row.preview || '').trim()).find(Boolean)
        || '';
      const parentId = String(authoritative.row.parent_conversation_id || authoritative.parentFromTable || '').trim() || null;
      const cliOrigin = owner.kind === 'cli';
      const lastModifiedTime = normalizeTimestamp(authoritative.row.last_modified_time);

      records.set(id, { id, cwd, title, preview, parentId, cliOrigin, lastModifiedTime, transcriptPath: owner.transcriptPath });
    }));

    const warnings = errors.length > 0
      ? ['Some Antigravity sessions may be missing because an index could not be read']
      : [];
    return { records, warnings };
  }

  async function summarizeTranscript(transcriptPath) {
    if (!summaryCache) {
      const content = await readFile(transcriptPath, 'utf8');
      return parseAntigravityTranscript(content).stats;
    }
    return summaryCache.summarize(
      transcriptPath,
      async (filePath) => parseAntigravityTranscript(await readFile(filePath, 'utf8')).stats,
      { provenance: 'live' },
    );
  }

  async function listWithDiagnostics(ctx) {
    const { records, warnings } = await loadMergedIndex(ctx.workspaceRoot);
    const items = Array.from(records.values());
    const settled = await Promise.allSettled(
      items.map(async (record) => buildSummaryFromRecord(record, await summarizeTranscript(record.transcriptPath))),
    );
    if (summaryCache) summaryCache.prune(items.map((item) => item.transcriptPath), { provenance: 'live' });
    const sessions = settled
      .filter((result) => result.status === 'fulfilled')
      .map((result) => result.value)
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    return { sessions, warnings };
  }

  async function list(ctx) {
    return (await listWithDiagnostics(ctx)).sessions;
  }

  function toRelation(record, stats) {
    const summary = buildSummaryFromRecord(record, stats);
    return {
      id: summary.id,
      path: summary.path,
      source: 'antigravity',
      name: summary.name || summary.firstPrompt || summary.id,
      cwd: summary.cwd,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    };
  }

  async function load(ctx, ref) {
    const parsed = parseSessionRef(ref);
    const id = parsed?.value || String(ref || '').replace(/^antigravity:/, '');
    if (!isSafeAntigravityId(id)) throw new Error('Invalid Antigravity session id');

    const { records } = await loadMergedIndex(ctx.workspaceRoot);
    const record = records.get(id);
    if (!record) throw new Error('Antigravity session not found');

    const [, content] = await Promise.all([stat(record.transcriptPath), readFile(record.transcriptPath, 'utf8')]);
    const parsedTranscript = parseAntigravityTranscript(content);
    const summary = buildSummaryFromRecord(record, parsedTranscript.stats);

    let parentSession = null;
    if (record.parentId && records.has(record.parentId)) {
      const parentRecord = records.get(record.parentId);
      const parentStats = await summarizeTranscript(parentRecord.transcriptPath).catch(() => null);
      if (parentStats) parentSession = toRelation(parentRecord, parentStats);
    }

    const childRecords = Array.from(records.values()).filter((candidate) => candidate.parentId === id);
    const childSessions = (await Promise.all(
      childRecords.map(async (child) => {
        const childStats = await summarizeTranscript(child.transcriptPath).catch(() => null);
        return childStats ? toRelation(child, childStats) : null;
      }),
    )).filter(Boolean).sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));

    return {
      ...summary,
      parentSession,
      childSessions,
      entries: parsedTranscript.entries,
      activeEntries: parsedTranscript.activeEntries,
      topicAnchors: parsedTranscript.topicAnchors,
    };
  }

  return { list, listWithDiagnostics, load };
}
