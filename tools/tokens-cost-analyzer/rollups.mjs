// Rollups derived from records, shared by the analyzer (which writes the local
// artifact) and the server (which re-derives them over merged records). One
// definition, because a daily total that disagreed between the two would be
// invisible until a user compared the widget with the dashboard.

import { normalizeModelProvider } from '../shared-web/model-normalization.mjs';

export function dailyUsage(records) {
  const byDay = new Map();
  for (const record of records) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(record.date || '')) continue;
    const current = byDay.get(record.date) || { date: record.date, tokens: 0, records: 0 };
    current.tokens += Number(record.totalTokens) || 0;
    current.records += 1;
    byDay.set(record.date, current);
  }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The By Workspace rollup. The displayed key is `machineId/workspaceId`:
 * `sourceKey` comes from merge, `workspaceId` from the producing machine's
 * scan-time attribution, and the rows sum exactly to the total.
 */
export function workspaceKey(record) {
  const machineId = record.sourceKey || 'unknown-machine';
  const workspaceId = record.workspaceId || 'unknown-workspace';
  return `${machineId}/${workspaceId}`;
}

/**
 * The transport behind every filterable usage view. Records are folded
 * server-side into one cell per (UTC day, agent tool, machine, workspace,
 * provider, model) so the browser can filter and re-bucket exactly without ever
 * receiving the private record set. Cells partition the dated records, which is
 * what makes conservation a property of the data rather than of the chart code.
 *
 * The grain is the day rather than the week the first chart happens to draw:
 * the daily heatmap follows the same machine/workspace cohort, and a coarser
 * cell cannot be split back apart. On this workspace's ~48k records the daily
 * grain is ~300 cells, so the finer transport costs nothing worth trading.
 *
 * Model identity travels as the adapter's own normalized label *plus* its
 * normalized provider, kept apart rather than pre-joined: whether a provider
 * qualifies a label is a display decision, and the browser owns it (see
 * `modelIdentity` in `public/usage-breakdown.js`). Adding both fields to the
 * grain cost 306 → 344 cells on the real local report — a tenth more, because a
 * machine's model mix barely varies within one UTC day.
 *
 * Missing attribution is carried as an empty string, not as an invented label:
 * the display name for "unknown" is a UI decision, and the browser owns it.
 */
export function usageCells(records) {
  const cells = new Map();
  let undatedTokens = 0;
  let undatedRecords = 0;
  for (const record of records) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(record.date || '') ? record.date : null;
    if (!date) {
      // Undated records cannot sit on a time axis, so they are disclosed as a
      // count rather than silently dropped or given a fabricated bucket.
      undatedTokens += Number(record.totalTokens) || 0;
      undatedRecords += 1;
      continue;
    }
    const source = record.source || '';
    const machineId = record.sourceKey || '';
    const workspaceId = record.workspaceId || '';
    const provider = normalizeModelProvider(record.source, record.provider);
    const model = record.modelLabel || record.model || '';
    // JSON rather than a delimiter: the parts are free-form strings, and the
    // previous NUL separator made this file binary to git, so its diffs were
    // unreviewable. A structural key cannot collide and stays readable.
    const key = JSON.stringify([date, source, machineId, workspaceId, provider, model]);
    const current = cells.get(key) || newCell(date, source, machineId, workspaceId, provider, model);
    current.tokens += Number(record.totalTokens) || 0;
    current.records += 1;
    current.unknownCostRecords += isUnknownCost(record) ? 1 : 0;
    addCosts(current, record);
    cells.set(key, current);
  }
  return { cells: [...cells.values()].map(finishCell).sort(compareCells), undatedTokens, undatedRecords };
}

function newCell(date, source, machineId, workspaceId, provider, model) {
  return {
    date, source, machineId, workspaceId, provider, model,
    tokens: 0, records: 0, unknownCostRecords: 0,
    recordedCost: 0, estimatedCost: 0,
    recordedCostRecords: 0, estimatedCostRecords: 0,
    costExcludedRecords: 0, costExcludedTokens: 0,
  };
}

/**
 * Cost travels as a sum *and* as a count of the records that actually carried a
 * value, because a cost metric has three states one number cannot express:
 * priced, unpriced, and excluded by decision. Without the counts a group with no
 * available cost renders as `$0` and reads as free usage. Currency-excluded
 * records are carried apart from unpriced ones: their tokens stay attributable,
 * their cost was removed deliberately, and conflating the two would report a
 * merge decision as a data-quality problem.
 */
function addCosts(cell, record) {
  if (record.costExcluded) {
    cell.costExcludedRecords += 1;
    cell.costExcludedTokens += Number(record.totalTokens) || 0;
    return;
  }
  if (record.recordedCost != null) {
    cell.recordedCost += Number(record.recordedCost) || 0;
    cell.recordedCostRecords += 1;
  }
  if (record.estimatedCost != null) {
    cell.estimatedCost += Number(record.estimatedCost) || 0;
    cell.estimatedCostRecords += 1;
  }
}

function finishCell(cell) {
  return { ...cell, recordedCost: round(cell.recordedCost), estimatedCost: round(cell.estimatedCost) };
}

function compareCells(a, b) {
  return a.date.localeCompare(b.date) || a.source.localeCompare(b.source) || a.machineId.localeCompare(b.machineId)
    || a.workspaceId.localeCompare(b.workspaceId) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model);
}

export function summarize(normalized, daily, subscriptions, merge = null) {
  const records = normalized.records || [];
  const byMonth = group(records, (r) => (r.date || 'unknown').slice(0, 7));
  const monthly = [...byMonth.entries()].map(([month, rows]) => {
    const tokens = sum(rows, 'totalTokens');
    const recorded = sum(rows, 'recordedCost');
    const estimated = sum(rows, 'estimatedCost');
    const subscription = subscriptions.byMonth.find((m) => m.month === month)?.amount || 0;
    return { month, tokens, recordedCost: round(recorded), estimatedCost: round(estimated), subscriptionCost: subscription, effectiveSubscriptionPer1M: tokens ? round(subscription / (tokens / 1_000_000)) : null };
  }).sort((a, b) => a.month.localeCompare(b.month));
  const sessions = sessionDrivers(records);
  return {
    generatedAt: normalized.generatedAt,
    workspaceRoot: normalized.workspaceRoot,
    analysis: aggregateAnalysis(normalized.analysis, merge),
    totals: {
      records: records.length,
      tokens: sum(records, 'totalTokens'),
      recordedCost: round(sum(records, 'recordedCost')),
      estimatedCost: round(sum(records, 'estimatedCost')),
      unknownCostRecords: records.filter(isUnknownCost).length,
      subscriptionCost: subscriptions.total,
    },
    warnings: [...warnings(normalized.warnings || [], records, subscriptions, normalized.analysis), ...(merge?.warnings || [])],
    byModel: rows(group(records, (r) => r.modelLabel || r.model || 'unknown-model')),
    bySource: rows(group(records, (r) => r.source || 'unknown-source')),
    byWorkspace: rows(group(records, workspaceKey)),
    usage: usageCells(records),
    merge,
    monthly,
    daily,
    subscriptions,
    sessionDrivers: sessions,
    topDrivers: sessions.slice(0, 12),
    latestSessions: sessions.slice().sort((a, b) => (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0)).slice(0, 12),
    topMessageDrivers: records.slice().sort(compareTopDrivers).slice(0, 12),
    trustIssues: trustIssues(records).slice(0, 50),
  };
}

// A currency-excluded record has no cost *by decision*, not for want of pricing
// Counting it as unknown/unpriced would report a deliberate exclusion
// as a data-quality problem.
function isUnknownCost(record) {
  return !record.costExcluded && record.recordedCost == null && record.estimatedCost == null;
}

function aggregateAnalysis(analysis, merge) {
  const base = analysis || { mode: 'unknown', limit: null, limitScope: 'unknown' };
  return merge?.coverageMode === 'limited' && base.mode !== 'limited' ? { ...base, mode: 'limited' } : base;
}

function trustIssues(records) {
  return records
    .filter((record) => isUnknownCost(record) || (record.warnings || []).length)
    .sort(compareTopDrivers)
    .map((record) => ({
      source: record.source,
      sourceKey: record.sourceKey,
      workspaceId: record.workspaceId,
      date: record.date,
      sessionId: record.sessionId,
      messageId: record.messageId,
      sessionRef: record.sessionRef,
      sessionBrowserPath: record.sessionBrowserPath,
      sessionTopicId: record.sessionTopicId,
      provider: record.provider,
      model: record.model,
      variant: record.variant,
      modelLabel: record.modelLabel,
      totalTokens: record.totalTokens,
      recordedCost: record.recordedCost,
      estimatedCost: record.estimatedCost,
      confidence: record.confidence,
      warnings: issueReasons(record),
    }));
}

function issueReasons(record) {
  const reasons = [...(record.warnings || [])];
  if (isUnknownCost(record) && !reasons.includes('unknown/unpriced cost')) reasons.push('unknown/unpriced cost');
  return reasons;
}

function topDriverCost(record) { return Math.max(Number(record.recordedCost) || 0, Number(record.estimatedCost) || 0); }
function compareTopDrivers(a, b) { return topDriverCost(b) - topDriverCost(a) || (Number(b.totalTokens) || 0) - (Number(a.totalTokens) || 0); }
function sessionDrivers(records) {
  const bySession = new Map();
  for (const record of records) {
    // Keyed by machine too: a session synced across two machines is two rows,
    // not one row wearing the first machine's provenance — which the deep-link
    // rule would then happily link, sending half its records to a local Session Browser.
    const key = `${record.sourceKey || 'unknown-machine'}:${record.source || 'unknown'}:${record.sessionId || record.sessionRef || 'unknown'}`;
    // Linkability is decided per row, so a session rollup must keep the
    // provenance of the records it folded rather than losing it to the sum.
    const current = bySession.get(key) || { source: record.source, sourceKey: record.sourceKey, workspaceId: record.workspaceId, sessionId: record.sessionId, sessionRef: record.sessionRef, sessionBrowserPath: record.sessionBrowserPath, sessionTopicId: record.sessionTopicId, date: record.date, model: record.model, modelLabel: record.modelLabel, totalTokens: 0, recordedCost: 0, estimatedCost: 0, recordedCostRecords: 0, estimatedCostRecords: 0, recordCount: 0, confidence: record.confidence };
    const activity = record.timestamp || record.date;
    if (Number.isFinite(Date.parse(activity)) && (!current.lastActivityAt || Date.parse(activity) > Date.parse(current.lastActivityAt))) {
      current.lastActivityAt = activity;
    }
    current.totalTokens += Number(record.totalTokens) || 0;
    if (record.recordedCost != null) {
      current.recordedCost += Number(record.recordedCost) || 0;
      current.recordedCostRecords += 1;
    }
    if (record.estimatedCost != null) {
      current.estimatedCost += Number(record.estimatedCost) || 0;
      current.estimatedCostRecords += 1;
    }
    // A session-level observation repeated on requests is not an additive metric.
    const excluded = record.provenance?.sessionExcludedCompactions;
    if (record.source === 'antigravity' && Number.isSafeInteger(excluded) && excluded > 0) {
      current.excludedCompactions = Math.max(current.excludedCompactions || 0, excluded);
    }
    current.recordCount += 1;
    current.date = [current.date, record.date].filter(Boolean).sort()[0] || null;
    current.modelLabel ||= record.modelLabel;
    current.model ||= record.model;
    if (current.confidence === 'unknown' && record.confidence) current.confidence = record.confidence;
    bySession.set(key, current);
  }
  return [...bySession.values()]
    .map((driver) => ({
      ...driver,
      recordedCost: driver.recordedCostRecords ? round(driver.recordedCost) : null,
      estimatedCost: driver.estimatedCostRecords ? round(driver.estimatedCost) : null,
    }))
    .sort(compareTopDrivers);
}

function rows(map) { return [...map.entries()].map(([key, records]) => ({ key, records: records.length, tokens: sum(records, 'totalTokens'), recordedCost: round(sum(records, 'recordedCost')), estimatedCost: round(sum(records, 'estimatedCost')), unknown: records.filter(isUnknownCost).length })).sort((a, b) => b.tokens - a.tokens); }
function warnings(adapterWarnings, records, subscriptions, analysis = null) {
  const result = adapterWarnings.map((w) => `${w.source}: ${w.warning}`);
  if (analysis?.mode === 'limited') result.push(`Analysis is limited to the latest ${analysis.limit} sessions/files per source; totals are not full-history.`);
  const unknown = records.filter(isUnknownCost).length;
  if (unknown) result.push(`${unknown} records have unknown/unpriced cost`);
  const unpriced = records.filter((r) => (r.warnings || []).includes('unpriced model')).length;
  if (unpriced) result.push(`${unpriced} records use unpriced models`);
  const currencies = subscriptions?.currencies || [];
  if (currencies.length > 1) result.push(`Subscription records use multiple currencies (${currencies.join(', ')}); token estimates are USD pricing-table estimates, so subscription totals are not directly comparable until records are normalized manually.`);
  else if (currencies.length === 1 && currencies[0] !== 'USD') result.push(`Subscription records are in ${currencies[0]} while token estimates are USD pricing-table estimates; compare trends only, not combined totals, until subscription records are manually converted to USD.`);
  return result;
}
function group(items, keyFn) { const map = new Map(); for (const item of items) { const key = keyFn(item); if (!map.has(key)) map.set(key, []); map.get(key).push(item); } return map; }
function sum(items, field) { return items.reduce((total, item) => total + (Number(item[field]) || 0), 0); }
export function round(value) { return Math.round((Number(value) || 0) * 1000000) / 1000000; }
