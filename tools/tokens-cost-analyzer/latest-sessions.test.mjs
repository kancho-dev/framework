import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './rollups.mjs';

const reportFor = (records) => summarize({ records, warnings: [] }, [], { total: 0, byMonth: [] });
const record = (sessionId, timestamp, estimatedCost = 1) => ({
  source: 'pi', sourceKey: 'local', sessionId, timestamp,
  date: timestamp?.slice(0, 10), totalTokens: 10, estimatedCost,
});

test('latest sessions ranks resumed activity, limits to 12, and leaves cost drivers unchanged', () => {
  const records = Array.from({ length: 13 }, (_, i) => record(`session-${i}`, `2026-09-${String(i + 1).padStart(2, '0')}T12:00:00Z`, i + 1));
  records.push(record('session-0', '2026-09-13T13:00:00Z', 0.5));
  const report = reportFor(records.reverse());
  assert.deepEqual(report.latestSessions.map((row) => row.sessionId), ['session-0', ...Array.from({ length: 11 }, (_, i) => `session-${12 - i}`)]);
  const resumed = report.latestSessions[0];
  assert.equal(resumed.lastActivityAt, '2026-09-13T13:00:00Z');
  assert.equal(resumed.date, '2026-09-01');
  assert.equal(resumed.estimatedCost, 1.5);
  assert.equal(resumed.totalTokens, 20);
  assert.equal(resumed.recordCount, 2);
  assert.equal(report.topDrivers[0].sessionId, 'session-12');
  assert.equal(report.sessionDrivers.length, 13);
});

test('latest sessions handles empty reports, undated rows, date-only records, and machine isolation', () => {
  assert.deepEqual(reportFor([]).latestSessions, []);
  const report = reportFor([
    record('undated', undefined),
    { ...record('same', undefined), date: '2026-09-12' },
    { ...record('same', '2026-09-12T01:00:00Z'), sourceKey: 'remote' },
  ]);
  assert.deepEqual(report.latestSessions.map((row) => [row.sessionId, row.sourceKey]), [['same', 'remote'], ['same', 'local'], ['undated', 'local']]);
});
