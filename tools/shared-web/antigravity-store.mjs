import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const MAX_BYTES = 128 * 1024 * 1024;

export function isSafeAntigravityId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes('..');
}

export function decodeWorkspaceUris(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap(uri => {
    if (typeof uri !== 'string' || !uri.startsWith('file://')) return [];
    try { return [fileURLToPath(uri)]; } catch { return []; }
  });
}

async function copyBounded(path, dest) {
  if ((await stat(path)).size > MAX_BYTES) throw new Error('Antigravity database exceeds snapshot size limit');
  await copyFile(path, dest);
}

// Even sqlite3 -readonly can create sidecars. Only open the disposable copy.
export async function withReadOnlyDbSnapshot(dbPath, run) {
  const tmp = await mkdtemp(join(tmpdir(), 'ag-db-'));
  const dest = join(tmp, 'conversation_summaries.db');
  try {
    await copyBounded(dbPath, dest);
    let hasWal = true;
    try { await copyBounded(`${dbPath}-wal`, `${dest}-wal`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; hasWal = false; }
    return await run(dest, { hasWal });
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

export async function querySnapshotDb(path, sql, { timeoutMs = 5000, hasWal = false } = {}) {
  const query = async db => {
    const { stdout } = await exec('sqlite3', ['-readonly', '-json', db, sql], { timeout: timeoutMs, maxBuffer: 50 * 1024 * 1024 });
    return stdout.trim() ? JSON.parse(stdout) : [];
  };
  try { return await query(path); }
  catch (error) {
    if (hasWal || !String(error.stderr || error.message).includes('unable to open database file')) throw error;
    return query(`${pathToFileURL(path).href}?mode=ro&immutable=1`);
  }
}

export function queryAntigravityDb(path, sql, { timeoutMs = 5000 } = {}) {
  return withReadOnlyDbSnapshot(path, (dest, { hasWal }) => querySnapshotDb(dest, sql, { timeoutMs, hasWal }));
}
