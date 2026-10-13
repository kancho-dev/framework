const searchableText = (session) => [
  session.sessionId,
  session.sessionRef,
  session.source,
  session.sourceKey,
  session.workspaceId,
  session.model,
  session.modelLabel,
  session.date,
].filter(Boolean).join(' ').toLocaleLowerCase();

export function searchSessions(sessions, query, limit = 50) {
  const terms = String(query || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return (sessions || [])
    .filter((session) => {
      const haystack = searchableText(session);
      return terms.every((term) => haystack.includes(term));
    })
    .slice(0, limit);
}

export function sessionSearchResults(sessions, query, linkFor, limit = 50) {
  return searchSessions(sessions, query, limit).map((session) => ({
    session,
    link: linkFor(session),
  }));
}
