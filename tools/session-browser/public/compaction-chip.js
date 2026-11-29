const COMPACTION_SOURCES = new Set(['pi', 'antigravity']);

export function compactionChip(session, { details = false } = {}) {
  const count = session.compactionCount;
  if (!COMPACTION_SOURCES.has(session.source) || !Number.isInteger(count) || count <= 0) return '';
  const scope = session.source === 'pi' ? ' on the current session branch' : '';
  return `<span class="badge compaction-badge" title="${count} recorded compaction events${scope}">${details ? `Compacted · ${count}` : 'C'}</span>`;
}
