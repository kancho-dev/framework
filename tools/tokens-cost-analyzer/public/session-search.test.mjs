import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { summarize } from '../rollups.mjs';
import { estimateCost } from '../cost-estimator.mjs';
import { searchSessions, sessionSearchResults } from './session-search.js';

const sessions = [
  { sessionId: 'abc-123', sessionRef: '/sessions/abc.jsonl', source: 'pi-local', sourceKey: 'mac', workspaceId: 'framework', modelLabel: 'openai/gpt-test', date: '2026-09-17' },
  { sessionId: 'xyz-789', source: 'claude-code', sourceKey: 'archive', workspaceId: 'client', modelLabel: 'anthropic/claude-test', date: '2026-09-16' },
];
const baseRecord = { source: 'pi', sourceKey: 'mac', workspaceId: 'framework', sessionId: 'mixed', date: '2026-09-17', totalTokens: 100 };
const reportFor = (records) => summarize({ records, warnings: [] }, [], { total: 0, byMonth: [] });

test('searchSessions independently finds every promised field and combines terms', () => {
  for (const query of ['ABC', '/sessions/abc', 'pi-local', 'mac', 'framework', 'gpt-test', '2026-09-17']) {
    assert.deepEqual(searchSessions(sessions, query), [sessions[0]], query);
  }
  assert.deepEqual(searchSessions(sessions, 'archive claude'), [sessions[1]]);
  assert.deepEqual(searchSessions(sessions, '   '), []);
});

test('sessionSearchResults preserves the session amount and guarded deep link without classifying coverage', () => {
  const session = { ...sessions[0], estimatedCost: 0 };
  const link = { href: '../sessions/?selectSession=abc-123', root: '/work' };
  assert.deepEqual(sessionSearchResults([session], 'abc-123', () => link), [{ session, link }]);
});

test('searchSessions limits broad result sets', () => {
  assert.equal(searchSessions([sessions[0], sessions[0]], 'pi-local', 1).length, 1);
});

test('search retains available sums, zero, missing estimates and machine isolation', () => {
  const report = reportFor([
    { ...baseRecord, estimatedCost: 1.25, recordedCost: 1 },
    { ...baseRecord, recordedCost: 3, estimatedCost: null },
    { ...baseRecord, estimatedCost: null, recordedCost: null, costExcluded: true },
    { ...baseRecord, sourceKey: 'remote', estimatedCost: 0 },
    { ...baseRecord, sessionId: 'unavailable', recordedCost: 5 },
    { ...baseRecord, sessionId: 'excluded', costExcluded: true },
  ]);
  const results = sessionSearchResults(report.sessionDrivers, 'mixed', (row) => row.sourceKey === 'mac' ? 'guarded-local-link' : null);
  assert.equal(results.length, 2);
  const local = results.find((result) => result.session.sourceKey === 'mac');
  const remote = results.find((result) => result.session.sourceKey === 'remote');
  assert.equal(local.session.estimatedCost, 1.25);
  assert.equal(local.session.recordedCost, 4);
  assert.equal(local.session.recordCount, 3);
  assert.equal(local.session.totalTokens, 300);
  assert.equal(local.link, 'guarded-local-link');
  assert.equal(remote.session.estimatedCost, 0);
  assert.equal(remote.session.recordedCost, null);
  assert.equal(remote.link, null);
  for (const id of ['unavailable', 'excluded']) {
    assert.equal(sessionSearchResults(report.sessionDrivers, id, () => null)[0].session.estimatedCost, null);
  }
  assert.equal(report.totals.recordedCost, 9);
  assert.equal(report.totals.estimatedCost, 1.25);
  assert.equal(report.totals.unknownCostRecords, 0);
});

test('partial estimator amounts and existing unknown/unpriced diagnostics survive search', () => {
  const tokens = { input: { value: 1_000_000 }, output: { value: 100 }, cacheRead: { value: 0 }, cacheWrite: { value: 0 } };
  const estimate = estimateCost(tokens, { input: 1, cacheRead: 0, cacheWrite: 0 });
  assert.equal(estimate.class, 'estimated-partial');
  assert.deepEqual(estimate.warnings, ['unpriced output tokens']);
  const unknown = estimateCost(tokens, null);
  assert.equal(unknown.class, 'unknown');
  const report = reportFor([
    { ...baseRecord, sessionId: 'partial', estimatedCost: estimate.cost, estimatedCostClass: estimate.class, warnings: estimate.warnings },
    { ...baseRecord, sessionId: 'unpriced', estimatedCost: unknown.cost, estimatedCostClass: unknown.class, warnings: unknown.warnings },
  ]);
  assert.equal(sessionSearchResults(report.sessionDrivers, 'partial', () => null)[0].session.estimatedCost, 1);
  assert.equal(sessionSearchResults(report.sessionDrivers, 'unpriced', () => null)[0].session.estimatedCost, null);
  assert.equal(report.totals.estimatedCost, 1);
  assert.equal(report.totals.unknownCostRecords, 1);
  assert.ok(report.warnings.includes('1 records have unknown/unpriced cost'));
  assert.ok(report.warnings.includes('1 records use unpriced models'));
  assert.deepEqual(report.trustIssues.find((row) => row.sessionId === 'partial').warnings, ['unpriced output tokens']);
  assert.deepEqual(report.trustIssues.find((row) => row.sessionId === 'unpriced').warnings, ['unpriced model', 'unknown/unpriced cost']);
});

test('an empty search relies on its placeholder without duplicating helper copy', async () => {
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  assert.match(html, /id="session-search"[^>]*placeholder="Session ID, path, source, machine, workspace, model, or date"/);
  assert.match(html, /id="session-search-results"[^>]*><\/div>/);
});

test('report exposes every session and its amount, not only top drivers', () => {
  const records = Array.from({ length: 13 }, (_, index) => ({
    ...baseRecord, sessionId: `session-${index}`, estimatedCost: index === 0 ? null : index,
  }));
  const report = reportFor(records);
  assert.equal(report.topDrivers.length, 12);
  assert.equal(report.sessionDrivers.length, 13);
  assert.equal(sessionSearchResults(report.sessionDrivers, 'session-0', () => null)[0].session.estimatedCost, null);
  assert.equal(sessionSearchResults(report.sessionDrivers, 'session-1 mac', () => null).find(({ session }) => session.sessionId === 'session-1').session.estimatedCost, 1);
});
