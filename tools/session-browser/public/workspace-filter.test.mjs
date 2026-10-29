import test from 'node:test';
import assert from 'node:assert/strict';
import { matchingWorkspaceOptions, activateWorkspaceFilter } from './workspace-filter.js';

const options = [
  { value: 'all', label: 'All work dirs' },
  { value: '/exact/Alpha', label: 'Display Alpha' },
  { value: '/exact/Beta', label: 'Display Beta' },
];

test('dropdown search reuses tag-style case-insensitive terms against displayed labels, retaining exact identities', () => {
  assert.deepEqual(matchingWorkspaceOptions(options, 'ALPHA display'), options.slice(0, 2));
  assert.deepEqual(matchingWorkspaceOptions(options, '/exact'), [options[0]]);
  assert.deepEqual(matchingWorkspaceOptions(options, ''), options);
  assert.deepEqual(matchingWorkspaceOptions(options, 'missing'), [options[0]]);
  assert.deepEqual(matchingWorkspaceOptions([options[0]], ''), [options[0]]);
});

test('option search does not mutate source options or applied selection', () => {
  const source = options.map((option) => ({ ...option, selected: option.value === '/exact/Beta' }));
  const before = structuredClone(source);
  matchingWorkspaceOptions(source, 'alpha');
  assert.deepEqual(source, before);
});

for (const open of [false, true]) {
  test(`workspace chip replaces workspace, reveals disclosure (initially ${open}), and preserves other state`, () => {
    const state = { cwdFilter: '/old', tagFilter: 'tag', sourceFilter: 'pi', selectedPath: 'reader', sortMode: 'created-asc' };
    const before = { ...state };
    const search = { value: 'concealing query' };
    const disclosure = { open };
    let prevented = false;
    let stopped = false;
    let persisted;
    let rendered;
    const handled = activateWorkspaceFilter({
      target: { closest: () => ({ dataset: { workspace: '/work/Beta' } }) },
      preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
    }, { state, resetSearch() { search.value = ''; }, disclosure,
      render() { assert.equal(search.value, ''); },
      persist() { persisted = state.cwdFilter; },
      renderSessions() { rendered = state.cwdFilter; },
    });
    assert.equal(handled, true);
    assert.equal(prevented && stopped, true);
    assert.deepEqual(state, { ...before, cwdFilter: '/work/Beta' });
    assert.equal(disclosure.open, true);
    assert.equal(persisted, '/work/Beta');
    assert.equal(rendered, '/work/Beta');
  });
}

test('ordinary card interactions are not consumed', () => {
  assert.equal(activateWorkspaceFilter({ target: { closest: () => null } }, {}), false);
});
