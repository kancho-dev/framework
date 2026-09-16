import test from 'node:test';
import assert from 'node:assert/strict';
import { matchingTags, matchesTagFilter, syncTagFilterControl, validTagFilter } from './tag-filter.js';

test('matchingTags filters case-insensitively, sorts, deduplicates, and handles boundary queries', () => {
  const cases = [
    [['Release', 'needs-review', 'reviewed'], 'REVIEW', ['needs-review', 'reviewed']],
    [['release', 'needs-review', 'reviewed'], 'needs view', ['needs-review']],
    [['zeta', 'Alpha', 'Alpha'], '', ['Alpha', 'zeta']],
    [['Alpha'], 'missing', []],
  ];
  for (const [tags, query, expected] of cases) assert.deepEqual(matchingTags(tags, query), expected);
});

test('selected and cleared tag filters retain existing filtering behavior', () => {
  assert.equal(validTagFilter(['release', 'review'], 'review'), 'review');
  assert.equal(matchesTagFilter(['review'], 'review'), true);
  assert.equal(matchesTagFilter(['release'], 'review'), false);
  assert.equal(validTagFilter(['release'], 'missing'), 'all');
  assert.equal(matchesTagFilter([], 'all'), true);
});

test('list refresh control sync preserves a focused query with no selected tag', () => {
  const input = { value: 'rev', title: '' };

  syncTagFilterControl(input, 'all', { preserveQuery: true });
  syncTagFilterControl(input, 'all', { preserveQuery: true });

  assert.equal(input.value, 'rev');
  assert.equal(input.title, 'All tags');
});

test('control sync renders selected and explicitly cleared tag values', () => {
  const input = { value: 'draft', title: '' };
  syncTagFilterControl(input, 'review');
  assert.deepEqual(input, { value: 'review', title: 'Filtering by review' });
  syncTagFilterControl(input, 'all');
  assert.deepEqual(input, { value: '', title: 'All tags' });
});
