import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CACHE_TTL_MS, claudeGauges, codexGauge, codexGauges, createSubscriptionLimitsReader, readClaudeKeychain, readClaudeUsage, selectCodexWeeklyWindow, subscriptionLimits, WEEKLY_WINDOW_MINS } from './subscription-limits.mjs';

const [weeklyGauge, fiveHourGauge] = [
  (usage, asOf) => claudeGauges(usage, asOf)[0],
  (usage, asOf) => claudeGauges(usage, asOf)[1],
];

const ASOF = '2026-07-24T20:00:00.000Z';
const RESET_SECONDS = 1_784_000_000;

function codexResponse(windows) {
  return { rateLimits: windows };
}

test('selects the weekly Codex window by duration, not by primary position', () => {
  const response = codexResponse({
    primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: RESET_SECONDS },
    secondary: { usedPercent: 25, windowDurationMins: WEEKLY_WINDOW_MINS, resetsAt: RESET_SECONDS },
  });
  assert.equal(selectCodexWeeklyWindow(response).usedPercent, 25);
  assert.equal(codexGauge(response, ASOF).remainingPercent, 75);
});

test('builds both Codex gauges from one response and identifies windows by duration', () => {
  const response = codexResponse({
    primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: RESET_SECONDS },
    secondary: { usedPercent: 25, windowDurationMins: WEEKLY_WINDOW_MINS, resetsAt: RESET_SECONDS },
  });
  const [weekly, fiveHour] = codexGauges(response, ASOF);
  assert.deepEqual(
    [weekly.id, weekly.remainingPercent, weekly.windowLabel, weekly.windowDurationMins],
    ['codex', 75, 'Weekly', WEEKLY_WINDOW_MINS],
  );
  assert.deepEqual(
    [fiveHour.id, fiveHour.remainingPercent, fiveHour.windowLabel, fiveHour.windowDurationMins],
    ['codex-five-hour', 10, '5 hour', 300],
  );
});

test('falls back to per-limit-id Codex snapshots when the default snapshot has no weekly window', () => {
  const response = {
    rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } },
    rateLimitsByLimitId: { codex: { primary: { usedPercent: 40, windowDurationMins: WEEKLY_WINDOW_MINS } } },
  };
  assert.equal(codexGauge(response, ASOF).remainingPercent, 60);
});

test('reports Codex unavailable when no weekly window is present or usable', () => {
  const missing = codexResponse({ primary: { usedPercent: 10, windowDurationMins: 300 } });
  assert.deepEqual(
    [codexGauge(missing, ASOF).status, codexGauge(missing, ASOF).reason],
    ['unavailable', 'no-weekly-window'],
  );
  const nullWindow = codexResponse({ primary: null, secondary: null });
  assert.equal(codexGauge(nullWindow, ASOF).status, 'unavailable');
  assert.equal(codexGauge(null, ASOF).reason, 'no-data');
  const nullPercent = codexResponse({ primary: { usedPercent: null, windowDurationMins: WEEKLY_WINDOW_MINS } });
  assert.equal(codexGauge(nullPercent, ASOF).status, 'unavailable');
});

test('never reports a null Codex window as fully remaining', () => {
  assert.notEqual(codexGauge(codexResponse({}), ASOF).remainingPercent, 100);
  assert.equal(codexGauge(codexResponse({}), ASOF).remainingPercent, null);
});

test('converts Codex reset seconds to ISO and omits absent resets', () => {
  const withReset = codexResponse({ primary: { usedPercent: 5, windowDurationMins: WEEKLY_WINDOW_MINS, resetsAt: RESET_SECONDS } });
  assert.equal(codexGauge(withReset, ASOF).resetsAt, new Date(RESET_SECONDS * 1000).toISOString());
  const withoutReset = codexResponse({ primary: { usedPercent: 5, windowDurationMins: WEEKLY_WINDOW_MINS, resetsAt: null } });
  assert.equal(codexGauge(withoutReset, ASOF).resetsAt, null);
});

test('reads both Claude windows from one usage response and keeps provider-reported provenance', () => {
  const usage = {
    five_hour: { utilization: 99, resets_at: '2026-07-24T22:00:00Z' },
    seven_day: { utilization: 62.4, resets_at: '2026-07-29T09:30:00Z' },
  };
  const [weekly, fiveHour] = claudeGauges(usage, ASOF);
  assert.deepEqual(
    [weekly.id, weekly.remainingPercent, weekly.resetsAt, weekly.windowLabel, weekly.windowDurationMins, weekly.source],
    ['claude-code', 38, '2026-07-29T09:30:00.000Z', 'Weekly', WEEKLY_WINDOW_MINS, 'provider-reported'],
  );
  assert.deepEqual(
    [fiveHour.id, fiveHour.remainingPercent, fiveHour.resetsAt, fiveHour.windowLabel, fiveHour.windowDurationMins, fiveHour.source],
    ['claude-code-five-hour', 1, '2026-07-24T22:00:00.000Z', '5 hour', 300, 'provider-reported'],
  );
});

test('reports each Claude window unavailable independently with a window-specific reason', () => {
  const weeklyOnly = { seven_day: { utilization: 30 } };
  assert.equal(fiveHourGauge(weeklyOnly, ASOF).reason, 'no-five-hour-window');
  assert.equal(weeklyGauge(weeklyOnly, ASOF).status, 'ok');
  const fiveHourOnly = { five_hour: { utilization: 10 } };
  assert.equal(weeklyGauge(fiveHourOnly, ASOF).reason, 'no-weekly-window');
  assert.equal(fiveHourGauge(fiveHourOnly, ASOF).status, 'ok');
  assert.equal(weeklyGauge({ seven_day: { utilization: null } }, ASOF).status, 'unavailable');
  assert.equal(fiveHourGauge({ five_hour: { utilization: null } }, ASOF).status, 'unavailable');
  assert.deepEqual(claudeGauges(null, ASOF).map((provider) => provider.reason), ['no-data', 'no-data']);
  assert.equal(weeklyGauge({ seven_day: { utilization: 20, resets_at: 'not-a-date' } }, ASOF).resetsAt, null);
});

test('clamps out-of-range utilization for display only', () => {
  assert.equal(weeklyGauge({ seven_day: { utilization: 140 } }, ASOF).remainingPercent, 0);
  assert.equal(weeklyGauge({ seven_day: { utilization: -20 } }, ASOF).remainingPercent, 100);
  assert.equal(fiveHourGauge({ five_hour: { utilization: 140 } }, ASOF).remainingPercent, 0);
});

test('providers fail independently and carry a coarse reason', async () => {
  const summary = await subscriptionLimits({
    readCodex: async () => { throw new Error('codex-timeout'); },
    readClaude: async () => ({
      five_hour: { utilization: 80, resets_at: '2026-07-24T22:00:00Z' },
      seven_day: { utilization: 30, resets_at: '2026-07-29T09:30:00Z' },
    }),
    now: () => new Date(ASOF),
  });
  const [codexWeekly, claudeWeekly, codexFiveHour, claudeFiveHour] = summary.providers;
  assert.equal(codexWeekly.status, 'unavailable');
  assert.equal(codexWeekly.reason, 'codex-timeout');
  assert.equal(codexFiveHour.reason, 'codex-timeout');
  assert.equal(claudeWeekly.status, 'ok');
  assert.equal(claudeWeekly.remainingPercent, 70);
  assert.equal(claudeFiveHour.status, 'ok');
  assert.equal(claudeFiveHour.remainingPercent, 20);
  assert.equal(summary.asOf, ASOF);
});

test('a single Claude read backs both windows, so they fail together on one failure', async () => {
  let reads = 0;
  const summary = await subscriptionLimits({
    readCodex: async () => ({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: WEEKLY_WINDOW_MINS } } }),
    readClaude: async () => { reads += 1; throw new Error('claude-token-expired'); },
    now: () => new Date(ASOF),
  });
  assert.equal(reads, 1);
  assert.deepEqual(summary.providers.map((provider) => provider.id), ['codex', 'claude-code', 'codex-five-hour', 'claude-code-five-hour']);
  assert.equal(summary.providers[0].status, 'ok');
  assert.equal(summary.providers[2].status, 'unavailable');
  assert.equal(summary.providers[2].reason, 'no-five-hour-window');
  assert.deepEqual([summary.providers[1].reason, summary.providers[3].reason], ['claude-token-expired', 'claude-token-expired']);
});

test('reduces unknown provider failures to coarse reasons without leaking detail', async () => {
  const cases = [
    {
      readCodex: async () => { throw new Error('Bearer sk-secret-token leaked in message'); },
      readClaude: async () => { throw new Error('claude-no-token'); },
      reasons: ['unreadable', 'claude-no-token', 'unreadable', 'claude-no-token'],
    },
    {
      readCodex: async () => ({ rateLimits: {} }),
      readClaude: async () => { throw new Error('Bearer sk-secret-token leaked in message'); },
      reasons: ['no-weekly-window', 'unreadable', 'no-five-hour-window', 'unreadable'],
    },
  ];
  for (const { readCodex, readClaude, reasons } of cases) {
    const summary = await subscriptionLimits({ readCodex, readClaude, now: () => new Date(ASOF) });
    assert.deepEqual(summary.providers.map((provider) => provider.reason), reasons);
    const serialized = JSON.stringify(summary);
    assert.ok(!serialized.includes('sk-secret-token'));
    assert.ok(!serialized.includes('Bearer'));
  }
});

test('stamps every provider with the same as-of time so staleness is comparable', async () => {
  const summary = await subscriptionLimits({
    readCodex: async () => ({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: WEEKLY_WINDOW_MINS } } }),
    readClaude: async () => ({ five_hour: { utilization: 50 }, seven_day: { utilization: 10 } }),
    now: () => new Date(ASOF),
  });
  assert.deepEqual(summary.providers.map((provider) => provider.asOf), [ASOF, ASOF, ASOF, ASOF]);
  assert.equal(summary.refreshIntervalMs, 600_000);
  assert.equal(CACHE_TTL_MS, 540_000);
});

test('collapses concurrent normal and forced reads onto one provider fetch', async () => {
  let resolveCodex;
  let codexReads = 0;
  const read = createSubscriptionLimitsReader({
    readCodex: () => {
      codexReads += 1;
      return new Promise((resolve) => { resolveCodex = resolve; });
    },
    readClaude: async () => ({}),
    now: () => new Date(ASOF),
  });

  const first = read();
  const concurrent = read();
  const forced = read({ force: true });
  assert.equal(codexReads, 1);
  resolveCodex({ rateLimits: {} });
  const [firstValue, concurrentValue, forcedValue] = await Promise.all([first, concurrent, forced]);
  assert.strictEqual(concurrentValue, firstValue);
  assert.strictEqual(forcedValue, firstValue);
});

test('serves fresh cached data normally while manual refresh bypasses freshness', async () => {
  let codexReads = 0;
  const read = createSubscriptionLimitsReader({
    readCodex: async () => { codexReads += 1; return { rateLimits: {} }; },
    readClaude: async () => ({}),
    now: () => new Date(ASOF),
  });

  await read();
  await read();
  assert.equal(codexReads, 1);
  await read({ force: true });
  assert.equal(codexReads, 2);
});

test('clears a rejected in-flight read so the next attempt can recover', async () => {
  let attempts = 0;
  const read = createSubscriptionLimitsReader({
    readCodex: async () => ({ rateLimits: {} }),
    readClaude: async () => ({}),
    now: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('clock-unavailable');
      return new Date(ASOF);
    },
  });

  await assert.rejects(read(), /clock-unavailable/);
  const recovered = await read();
  assert.equal(attempts, 2);
  assert.equal(recovered.asOf, ASOF);
});

// Claude credential sources. A fake fetch captures the bearer token so tests can
// assert which source supplied it; nothing here touches the real Keychain.
const FUTURE = Date.now() + 3_600_000;
const credentials = (accessToken, expiresAt = FUTURE) => JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } });

async function withClaudeHome(fileContents, run) {
  const home = await mkdtemp(join(tmpdir(), 'claude-home-'));
  try {
    if (fileContents !== undefined) await writeFile(join(home, '.credentials.json'), fileContents);
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function usageFetch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.headers.authorization);
    return { ok: true, status: 200, json: async () => ({ seven_day: { utilization: 10 } }) };
  };
  return { calls, fetchImpl };
}

function keychain(result) {
  const calls = { count: 0 };
  const read = async () => {
    calls.count += 1;
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, read };
}

test('Claude credentials file stays the first source on every platform', async () => {
  for (const platform of ['darwin', 'linux']) {
    await withClaudeHome(credentials('file-token'), async (claudeHome) => {
      const { calls, fetchImpl } = usageFetch();
      const store = keychain(credentials('keychain-token'));
      await readClaudeUsage({ claudeHome, fetchImpl, platform, readKeychain: store.read });
      assert.deepEqual(calls, ['Bearer file-token']);
      assert.equal(store.calls.count, 0);
    });
  }
});

test('macOS falls back to the Keychain when the credentials file is missing', async () => {
  await withClaudeHome(undefined, async (claudeHome) => {
    const { calls, fetchImpl } = usageFetch();
    const store = keychain(`${credentials('keychain-token')}\n`);
    const usage = await readClaudeUsage({ claudeHome, fetchImpl, platform: 'darwin', readKeychain: store.read });
    assert.deepEqual(calls, ['Bearer keychain-token']);
    assert.equal(usage.seven_day.utilization, 10);
  });
});

test('non-macOS platforms never consult the Keychain', async () => {
  for (const platform of ['linux', 'win32']) {
    await withClaudeHome(undefined, async (claudeHome) => {
      const store = keychain(credentials('keychain-token'));
      await assert.rejects(readClaudeUsage({ claudeHome, fetchImpl: usageFetch().fetchImpl, platform, readKeychain: store.read }), { message: 'claude-no-token' });
      assert.equal(store.calls.count, 0);
    });
  }
});

test('Keychain failures degrade to coarse unavailable reasons without a request', async () => {
  const cases = [
    { result: new Error('claude-no-token'), reason: 'claude-no-token' },
    { result: new Error('timeout'), reason: 'timeout' },
    { result: credentials('old-token', Date.now() - 1000), reason: 'claude-token-expired' },
    { result: 'not json', reason: 'unreadable' },
    { result: JSON.stringify({ claudeAiOauth: {} }), reason: 'claude-no-token' },
  ];
  await withClaudeHome(undefined, async (claudeHome) => {
    for (const { result, reason } of cases) {
      const { calls, fetchImpl } = usageFetch();
      const readKeychain = keychain(result).read;
      const summary = await subscriptionLimits({
        readCodex: async () => codexResponse({}),
        readClaude: () => readClaudeUsage({ claudeHome, fetchImpl, platform: 'darwin', readKeychain }),
        now: () => new Date(ASOF),
      });
      const claude = summary.providers.filter((provider) => provider.id.startsWith('claude-code'));
      assert.deepEqual(claude.map((provider) => [provider.status, provider.reason]), [['unavailable', reason], ['unavailable', reason]]);
      assert.deepEqual(calls, []);
    }
  });
});

test('Keychain read uses fixed security(1) arguments and maps a failed exit', async () => {
  const seen = [];
  const execFileImpl = (outcome) => (file, args, options, callback) => {
    seen.push({ file, args, shell: options.shell });
    callback(...outcome);
    return { kill: () => {} };
  };
  assert.equal(await readClaudeKeychain({ execFileImpl: execFileImpl([null, 'payload\n']) }), 'payload\n');
  assert.deepEqual(seen[0], { file: '/usr/bin/security', args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], shell: undefined });
  const missing = Object.assign(new Error('exit 44'), { code: 44, killed: false, signal: null });
  await assert.rejects(readClaudeKeychain({ execFileImpl: execFileImpl([missing, '']) }), { message: 'claude-no-token' });
});

test('Keychain deadline settles as timeout and kills a child that ignores SIGTERM', async () => {
  // A real child that ignores SIGTERM and would exit long after the deadline.
  let child;
  const execFileImpl = (file, args, options, callback) => {
    child = execFile(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 5000)'], options, callback);
    return child;
  };
  const started = Date.now();
  await assert.rejects(readClaudeKeychain({ execFileImpl, timeoutMs: 200 }), { message: 'timeout' });
  assert.ok(Date.now() - started < 1500, 'read settled at the deadline, not at child exit');
  await new Promise((resolve) => (child.exitCode !== null || child.signalCode ? resolve() : child.once('exit', resolve)));
  assert.equal(child.signalCode, 'SIGKILL');
});

test('a stuck Keychain read never holds healthy Codex gauges past the deadline', async () => {
  let killed = 0;
  const neverExits = () => ({ kill: () => { killed += 1; } });
  await withClaudeHome(undefined, async (claudeHome) => {
    const started = Date.now();
    const summary = await subscriptionLimits({
      readCodex: async () => codexResponse({
        primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: RESET_SECONDS },
        secondary: { usedPercent: 25, windowDurationMins: WEEKLY_WINDOW_MINS, resetsAt: RESET_SECONDS },
      }),
      readClaude: () => readClaudeUsage({
        claudeHome,
        fetchImpl: usageFetch().fetchImpl,
        platform: 'darwin',
        readKeychain: () => readClaudeKeychain({ execFileImpl: neverExits, timeoutMs: 100 }),
      }),
      now: () => new Date(ASOF),
    });
    assert.ok(Date.now() - started < 1500);
    assert.deepEqual(summary.providers.map((provider) => [provider.id, provider.status, provider.reason]), [
      ['codex', 'ok', null],
      ['claude-code', 'unavailable', 'timeout'],
      ['codex-five-hour', 'ok', null],
      ['claude-code-five-hour', 'unavailable', 'timeout'],
    ]);
    assert.equal(killed, 1);
  });
});
