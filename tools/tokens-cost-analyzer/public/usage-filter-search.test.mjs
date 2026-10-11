import test from 'node:test';
import assert from 'node:assert/strict';
import { eligibleWorkspaces, matchingOptions, reconcileWorkspaces } from './usage-filter-search.js';
import { usageFilterOptions, workspaceFilterKey } from './usage-breakdown.js';
import { filterBarModel } from './usage-filter-bar.js';
import { persistUsageFilters, restoreUsageFilters } from './usage-filter-continuity.js';

const cells = [
  { machineId: 'a', workspaceId: 'same', model: 'Alpha', tokens: 30 },
  { machineId: 'b', workspaceId: 'same', model: 'Beta', tokens: 20 },
  { machineId: '', workspaceId: '', tokens: 10 },
];
const options = usageFilterOptions(cells);
const key = workspaceFilterKey;
const selection = (machines = [], workspaces = []) => ({ machineIds: new Set(machines), workspaceKeys: new Set(workspaces), sources: new Set(), models: new Set() });

test('search matches displayed labels case-insensitively without changing cohort, counts, totals or order', () => {
  const chosen = selection([], [key('a', 'same')]);
  chosen.models.add('Alpha');
  const before = filterBarModel(options, chosen);
  assert.deepEqual(matchingOptions(options.models, 'ALP'), [options.models[0]]);
  assert.deepEqual(matchingOptions(options.models, ''), options.models);
  assert.deepEqual(matchingOptions(options.models, 'not-found'), []);
  assert.deepEqual(matchingOptions(options.workspaces, 'B / SAME').map((o) => o.value), [key('b', 'same')]);
  assert.deepEqual(matchingOptions(options.workspaces, 'not-found'), []);
  assert.deepEqual(filterBarModel(options, chosen), before);
});

test('workspaces use no-machine/all, single-machine and multi-machine union with qualified identities and unknown attribution', () => {
  assert.deepEqual(eligibleWorkspaces(options.workspaces, new Set()), options.workspaces);
  assert.deepEqual(eligibleWorkspaces(options.workspaces, new Set(['a'])).map((o) => o.value), [key('a', 'same')]);
  assert.deepEqual(eligibleWorkspaces(options.workspaces, new Set(['a', 'b'])).map((o) => o.value), [key('a', 'same'), key('b', 'same')]);
  assert.deepEqual(eligibleWorkspaces(options.workspaces, new Set([''])).map((o) => o.value), [key('', '')]);
});

test('machine changes retain compatible workspaces, remove incompatible and restricted stale values; clearing machines retains selection', () => {
  const chosen = selection(['a'], [key('a', 'same'), key('b', 'same'), 'stale']);
  assert.equal(reconcileWorkspaces(options.workspaces, chosen), true);
  assert.deepEqual([...chosen.workspaceKeys], [key('a', 'same')]);
  assert.equal(reconcileWorkspaces(options.workspaces, chosen), false);
  chosen.machineIds.clear();
  chosen.workspaceKeys.add('stale');
  assert.equal(reconcileWorkspaces(options.workspaces, chosen), false);
  assert.equal(chosen.workspaceKeys.size, 2);
});

test('saved-state restore and refreshed/missing report options reconcile against all available report workspaces', () => {
  let saved;
  const storage = { setItem: (_, value) => { saved = value; }, getItem: () => saved };
  persistUsageFilters(storage, 'scope', selection(['a', 'missing'], [key('a', 'same'), key('b', 'same'), 'stale']));
  const restored = restoreUsageFilters(storage, 'scope');
  reconcileWorkspaces(options.workspaces, restored);
  assert.deepEqual([...restored.workspaceKeys], [key('a', 'same')]);
  reconcileWorkspaces([], restored);
  assert.equal(restored.workspaceKeys.size, 0);
  assert.deepEqual([...restored.machineIds], ['a', 'missing']);
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['machineIds', 'models', 'sources', 'workspaceKeys']);
});
