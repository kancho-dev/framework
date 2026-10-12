export function compactionChip(session, { details = false } = {}) {
  const count = session.compactionCount;
  if (session.source !== 'pi' || !Number.isInteger(count) || count <= 0) return '';
  return `<span class="badge compaction-badge" title="${count} recorded compaction events on the current session branch">${details ? `Compacted · ${count}` : 'C'}</span>`;
}
