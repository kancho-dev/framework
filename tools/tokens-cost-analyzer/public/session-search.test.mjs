import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { summarize } from '../rollups.mjs';
import { estimatedCostState, searchSessions, sessionSearchResults } from './session-search.js';

const sessions = [
  { sessionId: 'abc-123', sessionRef: '/sessions/abc.jsonl', source: 'pi-local', sourceKey: 'mac', workspaceId: 'framework', modelLabel: 'openai/gpt-test', date: '2026-09-17' },
  { sessionId: 'xyz-789', source: 'claude-code', sourceKey: 'archive', workspaceId: 'client', modelLabel: 'anthropic/claude-test', date: '2026-09-16' },
];

test('searchSessions independently finds every promised field and combines terms', () => {
  for (const query of ['ABC', '/sessions/abc', 'pi-local', 'mac', 'framework', 'gpt-test', '2026-09-17']) {
    assert.deepEqual(searchSessions(sessions, query), [sessions[0]], query);
  }
  assert.deepEqual(searchSessions(sessions, 'archive claude'), [sessions[1]]);
  assert.deepEqual(searchSessions(sessions, '   '), []);
});

test('sessionSearchResults preserves the guarded deep link returned for a match', () => {
  const link = { href: '../sessions/?selectSession=abc-123', root: '/work' };
  assert.deepEqual(sessionSearchResults(sessions, 'abc-123', () => link), [{
    session: sessions[0],
    estimate: { kind: 'unavailable', unpriced: 0, excluded: 0 },
    link,
  }]);
});

test('searchSessions limits broad result sets', () => {
  assert.equal(searchSessions([sessions[0], sessions[0]], 'pi-local', 1).length, 1);
});

test('estimatedCostState distinguishes complete, partial, excluded, and unavailable estimates', () => {
  assert.deepEqual(estimatedCostState({ estimatedCost: 0, estimatedCostRecords: 1 }), { kind: 'complete', value: 0, unpriced: 0, excluded: 0 });
  assert.deepEqual(estimatedCostState({ estimatedCost: 2.5, estimatedCostRecords: 3, unknownCostRecords: 1, costExcludedRecords: 2 }), { kind: 'partial', value: 2.5, unpriced: 1, excluded: 2 });
  assert.deepEqual(estimatedCostState({ estimatedCost: null, estimatedCostRecords: 0, costExcludedRecords: 2 }), { kind: 'unavailable', unpriced: 0, excluded: 2 });
  assert.deepEqual(estimatedCostState({ estimatedCost: null, estimatedCostRecords: 0, unknownCostRecords: 2 }), { kind: 'unavailable', unpriced: 2, excluded: 0 });
});

test('an empty search relies on its placeholder without duplicating helper copy', async () => {
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  assert.match(html, /id="session-search"[^>]*placeholder="Session ID, path, source, machine, workspace, model, or date"/);
  assert.match(html, /id="session-search-results"[^>]*><\/div>/);
});

test('report exposes every session with cost coverage, not only top drivers', () => {
  const records = Array.from({ length: 13 }, (_, index) => ({
    source: 'pi', sourceKey: 'mac', workspaceId: 'framework', sessionId: `session-${index}`,
    date: '2026-09-17', totalTokens: 10, estimatedCost: index === 0 ? null : index,
  }));
  const report = summarize({ records, warnings: [] }, [], { total: 0, byMonth: [] });
  assert.equal(report.topDrivers.length, 12);
  assert.equal(report.sessionDrivers.length, 13);
  assert.equal(report.sessionDrivers.find((row) => row.sessionId === 'session-0').unknownCostRecords, 1);
  assert.equal(report.sessionDrivers.find((row) => row.sessionId === 'session-1').estimatedCostRecords, 1);
});

test('session rollups aggregate every estimate coverage counter across records', () => {
  const base = { source: 'pi', sourceKey: 'mac', workspaceId: 'framework', sessionId: 'mixed', date: '2026-09-17', totalTokens: 10 };
  const report = summarize({ records: [
    { ...base, estimatedCost: 1.25, recordedCost: 1 },
    { ...base, estimatedCost: null, recordedCost: null },
    { ...base, estimatedCost: null, recordedCost: null, costExcluded: true },
  ], warnings: [] }, [], { total: 0, byMonth: [] });
  const row = report.sessionDrivers[0];
  assert.deepEqual({
    estimatedCost: row.estimatedCost,
    recordedCost: row.recordedCost,
    estimatedCostRecords: row.estimatedCostRecords,
    recordedCostRecords: row.recordedCostRecords,
    unknownCostRecords: row.unknownCostRecords,
    costExcludedRecords: row.costExcludedRecords,
    recordCount: row.recordCount,
    totalTokens: row.totalTokens,
  }, {
    estimatedCost: 1.25,
    recordedCost: 1,
    estimatedCostRecords: 1,
    recordedCostRecords: 1,
    unknownCostRecords: 1,
    costExcludedRecords: 1,
    recordCount: 3,
    totalTokens: 30,
  });
});
