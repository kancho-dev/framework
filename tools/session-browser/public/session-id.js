export function copyableSessionId(detail) {
  const id = detail?.id;
  return typeof id === 'string' ? id.trim() : '';
}

export function sessionIdControl(detail) {
  const id = copyableSessionId(detail);
  return { id, hidden: !id, title: id ? `Copy session ID: ${id}` : '' };
}

export async function copySessionId(detail, copy) {
  const id = copyableSessionId(detail);
  if (!id) return false;
  await copy(id);
  return true;
}

export function bindCopySessionId({ button, getDetail, copy }) {
  button.addEventListener('click', () => copySessionId(getDetail(), copy));
}
