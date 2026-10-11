// Search is transient presentation state; compatibility is analysis state.
export function matchingOptions(options, query = '') {
  return options.filter((option) => option.label.toLowerCase().includes(query.toLowerCase()));
}

export function eligibleWorkspaces(options, machineIds) {
  return machineIds.size ? options.filter((option) => machineIds.has(option.machineId || '')) : options;
}

export function reconcileWorkspaces(options, selection) {
  const eligible = new Set(eligibleWorkspaces(options, selection.machineIds).map((option) => option.value));
  let changed = false;
  for (const value of selection.workspaceKeys) {
    // Missing values remain visible/removable when unrestricted. Under a machine
    // restriction they cannot establish compatibility and must be removed.
    if (selection.machineIds.size && !eligible.has(value)) {
      selection.workspaceKeys.delete(value);
      changed = true;
    }
  }
  return changed;
}

// Keep the search input node alive through selection and report refreshes.
export function updateFilterSection(section, { query, rows }) {
  const input = section.querySelector('[data-filter-search]');
  if (input && input.value !== query) input.value = query;
  const list = section.querySelector('[data-filter-rows]');
  const active = section.ownerDocument.activeElement;
  const focused = list.contains(active) ? active : null;
  const scroll = section.parentElement.scrollTop;
  list.innerHTML = rows;
  if (focused) {
    const replacement = [...list.querySelectorAll('input')].find((node) => node.value === focused.value);
    replacement?.focus({ preventScroll: true });
  }
  section.parentElement.scrollTop = scroll;
}
