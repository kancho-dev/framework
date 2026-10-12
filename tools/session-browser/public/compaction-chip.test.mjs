import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactionChip } from './compaction-chip.js';

test('recorded Pi compactions label cards and explain the details count', () => {
  const session = { source: 'pi', compactionCount: 2 };
  assert.match(compactionChip(session), />C<\/span>/);
  const header = compactionChip(session, { details: true });
  assert.match(header, />Compacted · 2<\/span>/);
  assert.match(header, /title="2 recorded compaction events on the current session branch"/);
});

test('missing or zero counts and other sources do not show compaction indicators', () => {
  for (const session of [{ source: 'pi' }, { source: 'pi', compactionCount: 0 }, { source: 'codex', compactionCount: 2 }]) {
    assert.equal(compactionChip(session), '');
    assert.equal(compactionChip(session, { details: true }), '');
  }
});
