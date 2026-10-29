import { matchingTags } from './tag-filter.js';

export function matchingWorkspaceOptions(options, query = '') {
  const labels = new Set(matchingTags(options.filter((option) => option.value !== 'all').map((option) => option.label), query));
  return options.filter((option) => option.value === 'all' || labels.has(option.label));
}

export function activateWorkspaceFilter(event, { state, resetSearch, disclosure, render, persist, renderSessions }) {
  const chip = event.target.closest('[data-workspace]');
  if (!chip) return false;
  event.preventDefault();
  event.stopPropagation();
  state.cwdFilter = chip.dataset.workspace;
  resetSearch();
  disclosure.open = true;
  render();
  persist();
  renderSessions();
  return true;
}
