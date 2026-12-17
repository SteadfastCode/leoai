// LeoRefresh due-calculation + re-entrancy contracts (LEO-077).
//
// Two halves:
//   1. The pure predicate. `isDueNow` was a bare UTC-hour equality, so one
//      missed cron fire — a container restart spanning the hour — cost a daily
//      entity a whole day and a weekly one a whole week, silently. The catch-up
//      arm must fix that WITHOUT ever letting the same entity refresh twice in
//      one period, so every assertion here is one of two kinds: "a missed slot
//      is recovered" or "a second run in the same period is impossible".
//   2. The tick's re-entrancy flag, driven through the real `runHourlyTick`
//      with the models and the scraper stubbed out: two overlapping calls must
//      put exactly ONE crawl in flight. The sequential loop inside a tick does
//      nothing about the next hour's fire landing on top of a running one, and
//      two concurrent Puppeteer crawls is what it exists to prevent.
//   3. The OTHER overlap, which the flag cannot see (LEO-172): a manual crawl
//      started from the dashboard while this tick is deciding. The flag only
//      knows about ticks, so the entity is skipped on the strength of the
//      active-scrape registry refusing the claim — and skipped without stamping
//      either schedule field, so the catch-up arm picks it up again rather than
//      recording a refresh that never ran.
//
// The models, the scraper and the persistence path are stubbed via require.cache
// before the service loads, so nothing here touches Mongo, Puppeteer, Voyage or
// a person.
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const srcDir = path.join(__dirname, '..', 'src');

function stubModule(resolvedPath, exportsObject) {
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: exportsObject,
  };
}

// --- stubs ------------------------------------------------------------------

let enabledEntities = [];
// Every Entity.findOneAndUpdate the service makes, with the field names it set.
// Two different writes land here and must never be conflated (LEO-126): the
// success stamp (leoRefreshLastRun, written only when a crawl finished) and the
// attempt stamp (leoRefreshLastAttempt, written when one starts).
let entityUpdates = [];

stubModule(require.resolve(path.join(srcDir, 'models', 'Entity.js')), {
  find: async () => enabledEntities,
  findOne: async () => null,
  findOneAndUpdate: async (filter, update) => {
    entityUpdates.push({ domain: filter.domain, fields: Object.keys(update || {}) });
    return {};
  },
});

function updatedWith(field) {
  return entityUpdates.filter((u) => u.fields.includes(field)).map((u) => u.domain);
}
const stampedDomains = () => updatedWith('leoRefreshLastRun');
const attemptedDomains = () => updatedWith('leoRefreshLastAttempt');
stubModule(require.resolve(path.join(srcDir, 'models', 'ScrapedPage.js')), {
  find: async () => [],
});
stubModule(require.resolve(path.join(srcDir, 'models', 'Conversation.js')), {
  find: async () => [],
});

let rescrapeCalls = 0;
let releaseRescrape = null;
// Held open only where a test needs a crawl in flight; everywhere else the stub
// returns at once, so a predicate that wrongly reports an entity due fails on an
// assertion rather than hanging the suite on a crawl nobody is going to release.
let holdCrawl = false;
// Set where a test needs the crawl to blow up the way a real one does — a
// Puppeteer launch failure, a site down hard (LEO-126).
let failRescrape = false;
stubModule(require.resolve(path.join(srcDir, 'services', 'scraper.js')), {
  rescrapeSite: async () => {
    rescrapeCalls++;
    if (holdCrawl) await new Promise((resolve) => { releaseRescrape = resolve; });
    if (failRescrape) throw new Error('stub: Failed to launch the browser process');
    return { changedUrls: [], unchangedUrls: [], skippedUrls: [], durationMs: 1 };
  },
});
stubModule(require.resolve(path.join(srcDir, 'services', 'scrapePersist.js')), {
  persistRescrapeResult: async () => ({
    pagesChanged: 0,
    chunksUpdated: 0,
    failedUrls: [],
    robotsDisallowed: [],
  }),
});

// NOT stubbed: leoRefresh claims domains on the real registry, and the LEO-172
// tests below need to hold one the way a dashboard-triggered crawl does.
const registry = require('../src/services/scrapeRegistry');

const {
  isDueNow,
  refreshDecision,
  effectiveSchedule,
  runHourlyTick,
  DAILY_MIN_GAP_MS,
  WEEKLY_MIN_GAP_MS,
  DAILY_CATCHUP_MS,
  WEEKLY_CATCHUP_MS,
} = require('../src/services/leoRefresh');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// 2026-08-10T03:00:00Z — 03:00 UTC is the Entity model's default refresh hour.
const AT_SLOT = Date.parse('2026-08-10T03:00:00Z');
const OFF_SLOT = Date.parse('2026-08-10T11:00:00Z');

// The default fixture carries a leoRefreshSubscriptionId because 'daily' is only
// honoured for a subscribed entity (LEO-134) — without one the cap would hold
// every "daily" case below to the weekly windows, which is its own section.
function entity(overrides = {}) {
  return {
    domain: 'example.com',
    leoRefreshEnabled: true,
    leoRefreshHour: 3,
    leoRefreshFrequency: 'daily',
    leoRefreshSubscriptionId: 'sub_leorefresh_test',
    leoRefreshLastRun: null,
    ...overrides,
  };
}

// Enabled by a superadmin rather than bought: no subscription id at all.
function comped(overrides = {}) {
  const e = entity(overrides);
  delete e.leoRefreshSubscriptionId;
  return e;
}

// --- the windows are the ones the item specified -----------------------------

test('windows: daily gap 20h / catch-up 26h, weekly gap 6d / catch-up 8d', () => {
  assert.equal(DAILY_MIN_GAP_MS, 20 * HOUR);
  assert.equal(DAILY_CATCHUP_MS, 26 * HOUR);
  assert.equal(WEEKLY_MIN_GAP_MS, 6 * DAY);
  assert.equal(WEEKLY_CATCHUP_MS, 8 * DAY);
  // The catch-up window must sit PAST the gap guard, or a catch-up could fire
  // on the heels of a real run.
  assert.ok(DAILY_CATCHUP_MS > DAILY_MIN_GAP_MS);
  assert.ok(WEEKLY_CATCHUP_MS > WEEKLY_MIN_GAP_MS);
});

// --- gates -------------------------------------------------------------------

test('disabled: never due, even at its own hour', () => {
  const e = entity({ leoRefreshEnabled: false, leoRefreshLastRun: new Date(AT_SLOT - 10 * DAY) });
  assert.equal(isDueNow(e, AT_SLOT), false);
  assert.equal(refreshDecision(e, AT_SLOT).reason, 'disabled');
});

test('missing entity: never due', () => {
  assert.equal(isDueNow(undefined, AT_SLOT), false);
});

// --- daily -------------------------------------------------------------------

test('daily: due at the scheduled hour, never refreshed before', () => {
  assert.equal(isDueNow(entity(), AT_SLOT), true);
  assert.equal(refreshDecision(entity(), AT_SLOT).reason, 'first-run');
});

test('daily: no leoRefreshLastRun field at all, at the scheduled hour, due', () => {
  const e = entity();
  delete e.leoRefreshLastRun;
  assert.equal(isDueNow(e, AT_SLOT), true);
});

test('daily: wrong hour, not due', () => {
  assert.equal(isDueNow(entity(), OFF_SLOT), false);
  assert.equal(refreshDecision(entity(), OFF_SLOT).reason, 'awaiting-first-slot');
});

test('daily: never refreshed is never caught up — switching LeoRefresh on does not crawl immediately', () => {
  // The unbounded "elapsed" of a null stamp must not read as a missed slot.
  assert.equal(isDueNow(entity(), OFF_SLOT), false);
  assert.equal(isDueNow(entity({ leoRefreshLastRun: undefined }), OFF_SLOT), false);
});

test('daily: at the scheduled hour, last run 23h ago, due (the normal cadence still works)', () => {
  const e = entity({ leoRefreshLastRun: new Date(AT_SLOT - 23 * HOUR) });
  assert.equal(isDueNow(e, AT_SLOT), true);
  assert.equal(refreshDecision(e, AT_SLOT).reason, 'hour-match');
});

test('daily: at the scheduled hour, last run 1h ago, NOT due (gap guard)', () => {
  const e = entity({ leoRefreshLastRun: new Date(AT_SLOT - 1 * HOUR) });
  assert.equal(isDueNow(e, AT_SLOT), false);
  assert.equal(refreshDecision(e, AT_SLOT).reason, 'gap-guard');
});

test('daily: wrong hour, last run 30h ago, due (catch-up after a missed slot)', () => {
  const e = entity({ leoRefreshLastRun: new Date(OFF_SLOT - 30 * HOUR) });
  assert.equal(isDueNow(e, OFF_SLOT), true);
  const d = refreshDecision(e, OFF_SLOT);
  assert.equal(d.reason, 'catch-up');
  assert.match(d.detail, /30h/);
});

test('daily: wrong hour, last run 26h ago exactly, due (window boundary is inclusive)', () => {
  const e = entity({ leoRefreshLastRun: new Date(OFF_SLOT - DAILY_CATCHUP_MS) });
  assert.equal(isDueNow(e, OFF_SLOT), true);
});

test('daily: wrong hour, last run 25h ago, NOT due (inside the catch-up window)', () => {
  const e = entity({ leoRefreshLastRun: new Date(OFF_SLOT - 25 * HOUR) });
  assert.equal(isDueNow(e, OFF_SLOT), false);
  assert.equal(refreshDecision(e, OFF_SLOT).reason, 'off-schedule');
});

test('daily: a caught-up run cannot be followed by a second one in the same day', () => {
  // Caught up at 11:00; every hour until the 20h gap guard clears is held.
  const caughtUp = new Date(OFF_SLOT);
  const e = entity({ leoRefreshLastRun: caughtUp });
  for (let h = 1; h <= 19; h++) {
    assert.equal(isDueNow(e, OFF_SLOT + h * HOUR), false, `h+${h} must be held`);
  }
  // Including the entity's own 03:00 slot, 16h later.
  assert.equal(isDueNow(e, OFF_SLOT + 16 * HOUR), false);
  assert.equal(new Date(OFF_SLOT + 16 * HOUR).getUTCHours(), 3);
});

// --- weekly ------------------------------------------------------------------

test('weekly: at the scheduled hour, last run 7d ago, due', () => {
  const e = entity({ leoRefreshFrequency: 'weekly', leoRefreshLastRun: new Date(AT_SLOT - 7 * DAY) });
  assert.equal(isDueNow(e, AT_SLOT), true);
  assert.equal(refreshDecision(e, AT_SLOT).reason, 'hour-match');
});

test('weekly: last run 3d ago, NOT due at any hour (gap guard)', () => {
  const e = entity({ leoRefreshFrequency: 'weekly', leoRefreshLastRun: new Date(AT_SLOT - 3 * DAY) });
  assert.equal(isDueNow(e, AT_SLOT), false);
  assert.equal(refreshDecision(e, AT_SLOT).reason, 'gap-guard');
  assert.equal(isDueNow(e, OFF_SLOT), false);
});

test('weekly: wrong hour, last run 8d ago, due (catch-up)', () => {
  const e = entity({ leoRefreshFrequency: 'weekly', leoRefreshLastRun: new Date(OFF_SLOT - 8 * DAY) });
  assert.equal(isDueNow(e, OFF_SLOT), true);
  assert.equal(refreshDecision(e, OFF_SLOT).reason, 'catch-up');
});

test('weekly: wrong hour, last run 7d ago, NOT due (inside the 8d catch-up window)', () => {
  const e = entity({ leoRefreshFrequency: 'weekly', leoRefreshLastRun: new Date(OFF_SLOT - 7 * DAY) });
  assert.equal(isDueNow(e, OFF_SLOT), false);
  assert.equal(refreshDecision(e, OFF_SLOT).reason, 'off-schedule');
});

// --- the weekly default and the comped cap (LEO-134) -------------------------
//
// Every entity in the database is a site that never agreed to be crawled, so
// the free cadence has to be the gentle one. Two halves: an unset frequency
// must read as weekly rather than daily, and 'daily' without a subscription
// must be held to the weekly windows — stored value untouched.

test('effectiveSchedule: an absent, null or unrecognised frequency reads as weekly', () => {
  for (const frequency of [undefined, null, '', 'monthly', 'DAILY']) {
    const schedule = effectiveSchedule(entity({ leoRefreshFrequency: frequency }));
    assert.equal(schedule.frequency, 'weekly', `${String(frequency)} must read as weekly`);
    assert.equal(schedule.capped, false, 'a weekly entity is not capped — it asked for weekly');
  }
  const absent = entity();
  delete absent.leoRefreshFrequency;
  assert.equal(effectiveSchedule(absent).frequency, 'weekly');
});

test('effectiveSchedule: daily is honoured with a subscription, capped without one', () => {
  const subscribed = effectiveSchedule(entity({ leoRefreshFrequency: 'daily' }));
  assert.deepEqual(subscribed, { requested: 'daily', frequency: 'daily', capped: false, comped: false });

  const free = effectiveSchedule(comped({ leoRefreshFrequency: 'daily' }));
  assert.deepEqual(free, { requested: 'daily', frequency: 'weekly', capped: true, comped: true });

  // An empty-string subscription id is no subscription.
  assert.equal(effectiveSchedule(comped({ leoRefreshSubscriptionId: '' })).comped, true);
  // And nothing at all is not a crash.
  assert.equal(effectiveSchedule(undefined).frequency, 'weekly');
});

test('comped + daily: held to the weekly gap at its own scheduled hour', () => {
  const e = comped({ leoRefreshLastRun: new Date(AT_SLOT - 23 * HOUR) });
  // The same entity WITH a subscription is due here — that is the control.
  assert.equal(isDueNow(entity({ leoRefreshLastRun: new Date(AT_SLOT - 23 * HOUR) }), AT_SLOT), true);

  assert.equal(isDueNow(e, AT_SLOT), false, 'a comped daily entity must not refresh after 23h');
  const d = refreshDecision(e, AT_SLOT);
  assert.equal(d.reason, 'gap-guard');
  assert.equal(d.capped, true);
  assert.equal(d.frequency, 'weekly');
  assert.equal(d.requestedFrequency, 'daily');
  assert.match(d.detail, /weekly gap guard/);
  assert.match(d.detail, /no LeoRefresh subscription/, 'the held line must name the source of the cap');
});

test('comped + daily: still refreshes on the weekly cadence, not never', () => {
  const e = comped({ leoRefreshLastRun: new Date(AT_SLOT - 7 * DAY) });
  assert.equal(isDueNow(e, AT_SLOT), true);
  assert.equal(refreshDecision(e, AT_SLOT).reason, 'hour-match');

  // And off-hour catch-up uses the weekly window, not the 26h daily one.
  assert.equal(isDueNow(comped({ leoRefreshLastRun: new Date(OFF_SLOT - 30 * HOUR) }), OFF_SLOT), false);
  assert.equal(isDueNow(comped({ leoRefreshLastRun: new Date(OFF_SLOT - 8 * DAY) }), OFF_SLOT), true);
});

test('comped + daily: every hour inside the weekly gap guard is held', () => {
  // The guard is 6d, deliberately under the 7d period, so the hour BEFORE it
  // clears is the last held one — including the entity's own 03:00 slot on each
  // of the five intervening days, which a daily schedule would have taken.
  const e = comped({ leoRefreshLastRun: new Date(AT_SLOT) });
  for (let h = 1; h < 6 * 24; h++) {
    assert.equal(isDueNow(e, AT_SLOT + h * HOUR), false, `h+${h} must be held`);
  }
  assert.equal(isDueNow(e, AT_SLOT + 6 * DAY), true, 'and it refreshes once the weekly gap clears');
});

test('comped, no frequency stored: the weekly windows apply with no cap flag', () => {
  const e = comped({ leoRefreshLastRun: new Date(AT_SLOT - 23 * HOUR) });
  delete e.leoRefreshFrequency;
  assert.equal(isDueNow(e, AT_SLOT), false);
  const d = refreshDecision(e, AT_SLOT);
  assert.equal(d.frequency, 'weekly');
  assert.equal(d.capped, false, 'nothing was overridden — weekly is simply the default');
  assert.equal(isDueNow(comped({ leoRefreshLastRun: new Date(AT_SLOT - 7 * DAY), leoRefreshFrequency: undefined }), AT_SLOT), true);
});

test('comped + weekly: no cap flag, and a disabled comped entity is still just disabled', () => {
  const weeklyFree = comped({ leoRefreshFrequency: 'weekly', leoRefreshLastRun: new Date(AT_SLOT - 7 * DAY) });
  assert.equal(isDueNow(weeklyFree, AT_SLOT), true);
  assert.equal(refreshDecision(weeklyFree, AT_SLOT).capped, false);

  const off = comped({ leoRefreshEnabled: false, leoRefreshLastRun: new Date(AT_SLOT - 10 * DAY) });
  assert.equal(refreshDecision(off, AT_SLOT).reason, 'disabled');
  // The cap is reported even on the disabled arm — the fields come from the
  // schedule, not from the due calculation.
  assert.equal(refreshDecision(off, AT_SLOT).frequency, 'weekly');
});

// --- junk inputs -------------------------------------------------------------

test('unreadable last-run stamp reads as never refreshed, not as an unreachable window', () => {
  const e = entity({ leoRefreshLastRun: 'not a date' });
  assert.equal(isDueNow(e, AT_SLOT), true);
  assert.equal(isDueNow(e, OFF_SLOT), false);
});

test('out-of-range leoRefreshHour falls back to the model default (03:00 UTC)', () => {
  const e = entity({ leoRefreshHour: 99 });
  assert.equal(isDueNow(e, AT_SLOT), true);
  assert.equal(isDueNow(e, OFF_SLOT), false);
});

test('a last run stamped in the future holds off rather than risking a double crawl', () => {
  const e = entity({ leoRefreshLastRun: new Date(AT_SLOT + 2 * DAY) });
  assert.equal(isDueNow(e, AT_SLOT), false);
  assert.equal(refreshDecision(e, AT_SLOT).reason, 'future-stamp');
});

// --- a failed crawl must not become an hourly re-crawl (LEO-126) -------------
//
// leoRefreshLastRun is stamped only when a crawl SUCCEEDS. Measuring the
// catch-up window from it alone meant a crawl that threw left the old stamp in
// place, so once it aged past 26h the entity read as "slot missed" in every
// hour that followed — 26h, 27h, 28h… — and one failed daily refresh turned
// into an indefinite hourly Puppeteer + embedding crawl against a site that was
// already failing. leoRefreshLastAttempt, stamped when a crawl STARTS, is what
// holds it; every assertion below is either "a failure is held" or "a failure
// is still eventually retried".

// What the DB holds after a crawl that started and threw: the previous success
// stamp untouched and stale, an attempt stamp from the run that failed.
function failedAt(when, overrides = {}) {
  return entity({
    leoRefreshLastRun: new Date(when - 30 * HOUR),
    leoRefreshLastAttempt: new Date(when),
    ...overrides,
  });
}

test('daily: a crawl that failed is not due again in any of the next 19 hours', () => {
  const e = failedAt(OFF_SLOT);
  for (let h = 1; h <= 19; h++) {
    assert.equal(isDueNow(e, OFF_SLOT + h * HOUR), false, `h+${h} must be held`);
  }
  // Including the entity's own 03:00 slot, 16h later — inside the gap guard.
  assert.equal(new Date(OFF_SLOT + 16 * HOUR).getUTCHours(), 3);
  assert.equal(isDueNow(e, OFF_SLOT + 16 * HOUR), false);

  const d = refreshDecision(e, OFF_SLOT + HOUR);
  assert.equal(d.reason, 'gap-guard');
  assert.equal(d.sinceSource, 'attempt');
  // The hold has to say what it is waiting on, or it reads as arbitrary.
  assert.match(d.detail, /never finished/);
});

test('daily: a failed crawl is still retried — catch-up measured from the attempt', () => {
  const e = failedAt(OFF_SLOT);
  assert.equal(isDueNow(e, OFF_SLOT + 25 * HOUR), false, 'inside the catch-up window');
  assert.equal(isDueNow(e, OFF_SLOT + DAILY_CATCHUP_MS), true);
  assert.equal(refreshDecision(e, OFF_SLOT + DAILY_CATCHUP_MS).reason, 'catch-up');
});

test('daily: a crawl that failed at its own hour is retried at that hour the next day', () => {
  const e = failedAt(AT_SLOT, { leoRefreshLastRun: new Date(AT_SLOT - 24 * HOUR) });
  assert.equal(isDueNow(e, AT_SLOT + 12 * HOUR), false);
  const d = refreshDecision(e, AT_SLOT + DAY);
  assert.equal(d.due, true);
  assert.equal(d.reason, 'hour-match');
  assert.equal(d.sinceSource, 'attempt');
});

test('a healthy run is unchanged: the success stamp is the later of the two', () => {
  // Both stamps are written on a working refresh, the attempt first and the
  // success when the crawl returns, so the later one — and the one every
  // window reads — is always the success.
  const e = entity({
    leoRefreshLastAttempt: new Date(AT_SLOT - 23 * HOUR - 40 * 60 * 1000),
    leoRefreshLastRun: new Date(AT_SLOT - 23 * HOUR),
  });
  const d = refreshDecision(e, AT_SLOT);
  assert.equal(d.due, true);
  assert.equal(d.reason, 'hour-match');
  assert.equal(d.sinceSource, 'run');
  assert.match(d.detail, /last run/);
});

test('an entity whose very first refresh failed waits for its slot, not the next hour', () => {
  const e = entity({ leoRefreshLastRun: null, leoRefreshLastAttempt: new Date(AT_SLOT) });
  const held = refreshDecision(e, AT_SLOT + HOUR);
  assert.equal(held.due, false);
  assert.equal(held.reason, 'gap-guard');
  assert.equal(held.sinceSource, 'attempt');
  assert.equal(isDueNow(e, AT_SLOT + DAY), true, 'and it tries again at its own hour');
});

test('no stamp of either kind still reads as never refreshed', () => {
  assert.equal(refreshDecision(entity(), OFF_SLOT).sinceSource, 'never');
  assert.equal(refreshDecision(entity(), OFF_SLOT).reason, 'awaiting-first-slot');
  assert.equal(refreshDecision(entity(), AT_SLOT).reason, 'first-run');
});

test('an unreadable attempt stamp falls back to the success stamp, it does not wedge the entity', () => {
  const e = entity({
    leoRefreshLastRun: new Date(OFF_SLOT - 30 * HOUR),
    leoRefreshLastAttempt: 'not a date',
  });
  const d = refreshDecision(e, OFF_SLOT);
  assert.equal(d.due, true);
  assert.equal(d.reason, 'catch-up');
  assert.equal(d.sinceSource, 'run');
});

test('weekly: a failed crawl is held for the weekly gap, caught up 8d after the attempt', () => {
  const e = entity({
    leoRefreshFrequency: 'weekly',
    leoRefreshLastRun: new Date(OFF_SLOT - 9 * DAY),
    leoRefreshLastAttempt: new Date(OFF_SLOT),
  });
  assert.equal(isDueNow(e, OFF_SLOT + 5 * DAY), false, 'inside the 6d gap guard');
  assert.equal(isDueNow(e, OFF_SLOT + 7 * DAY), false, 'past the gap, inside the 8d catch-up window');
  assert.equal(isDueNow(e, OFF_SLOT + WEEKLY_CATCHUP_MS), true);
});

// --- re-entrancy -------------------------------------------------------------

function fakeIo() {
  const sink = { emit() {}, except() { return { emit() {} } } };
  return { to: () => sink };
}

test('two overlapping ticks start exactly one crawl, and the second says why it skipped', async () => {
  rescrapeCalls = 0;
  releaseRescrape = null;
  holdCrawl = true;
  entityUpdates = [];
  enabledEntities = [entity({ domain: 'overlap.example.com' })];

  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };

  let first;
  let second;
  try {
    first = runHourlyTick(fakeIo(), AT_SLOT);
    // Let the first tick reach the held-open crawl before firing the next hour.
    while (rescrapeCalls === 0) await new Promise((r) => setImmediate(r));

    second = await runHourlyTick(fakeIo(), AT_SLOT + HOUR);
    assert.equal(rescrapeCalls, 1, 'the second tick must not start a second crawl');

    releaseRescrape();
    const firstResult = await first;
    assert.equal(firstResult.ran, true);
    assert.equal(firstResult.due, 1);
  } finally {
    console.log = realLog;
    holdCrawl = false;
    if (releaseRescrape) releaseRescrape();
    await first;
  }

  assert.equal(second.ran, false);
  assert.equal(second.reason, 'in-flight');
  assert.equal(rescrapeCalls, 1);
  assert.deepEqual(stampedDomains(), ['overlap.example.com']);
  assert.ok(
    lines.some((l) => l.includes('re-entrancy') && l.includes('still running')),
    `expected a re-entrancy line, got:\n${lines.join('\n')}`
  );
});

test('the flag is released, so the next tick after a crawl finishes runs normally', async () => {
  rescrapeCalls = 0;
  releaseRescrape = null;
  holdCrawl = true;
  entityUpdates = [];
  enabledEntities = [entity({ domain: 'again.example.com' })];

  const run = runHourlyTick(fakeIo(), AT_SLOT);
  while (rescrapeCalls === 0) await new Promise((r) => setImmediate(r));
  releaseRescrape();
  await run;

  // A day later, at its slot again: the guard must not be stuck on.
  const next = runHourlyTick(fakeIo(), AT_SLOT + DAY);
  while (rescrapeCalls < 2) await new Promise((r) => setImmediate(r));
  releaseRescrape();
  const result = await next;
  holdCrawl = false;
  assert.equal(result.ran, true);
  assert.equal(rescrapeCalls, 2);
});

test('the light tier names the cap as the source when a comped daily entity is held', async () => {
  rescrapeCalls = 0;
  holdCrawl = false;
  enabledEntities = [comped({ domain: 'capped.example.com', leoRefreshLastRun: new Date(AT_SLOT - HOUR) })];

  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    await runHourlyTick(fakeIo(), AT_SLOT);
  } finally {
    console.log = realLog;
  }

  assert.equal(rescrapeCalls, 0, 'a held entity must not be crawled');
  assert.ok(
    lines.some((l) => l.includes('held to weekly') && l.includes('no leoRefreshSubscriptionId')),
    `expected a cap line naming its source, got:\n${lines.join('\n')}`
  );
});

test('a tick with nothing due neither crawls nor leaves the flag raised', async () => {
  rescrapeCalls = 0;
  holdCrawl = false;
  enabledEntities = [entity({ domain: 'quiet.example.com', leoRefreshLastRun: new Date(AT_SLOT - HOUR) })];
  const result = await runHourlyTick(fakeIo(), AT_SLOT);
  assert.equal(result.reason, 'none-due');
  assert.equal(rescrapeCalls, 0);
  const again = await runHourlyTick(fakeIo(), AT_SLOT);
  assert.equal(again.reason, 'none-due');
});

test('a crawl that throws stamps the attempt and not the success (LEO-126)', async () => {
  rescrapeCalls = 0;
  holdCrawl = false;
  failRescrape = true;
  entityUpdates = [];
  // Stale success stamp: 30h old, so the catch-up arm claims it once — which
  // is correct. What must not happen is it claiming it again next hour.
  const broken = entity({ domain: 'broken.example.com', leoRefreshLastRun: new Date(OFF_SLOT - 30 * HOUR) });
  enabledEntities = [broken];

  const lines = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args) => { lines.push(args.join(' ')); };
  console.error = (...args) => { lines.push(args.join(' ')); };
  let result;
  try {
    result = await runHourlyTick(fakeIo(), OFF_SLOT);
  } finally {
    console.log = realLog;
    console.error = realError;
    failRescrape = false;
  }

  assert.equal(result.due, 1);
  assert.equal(rescrapeCalls, 1);
  assert.deepEqual(attemptedDomains(), ['broken.example.com']);
  assert.deepEqual(stampedDomains(), [], 'a crawl that threw must not stamp a success');
  assert.ok(
    lines.some((l) => l.includes('Failed for broken.example.com')),
    `expected the failure to be logged, got:\n${lines.join('\n')}`
  );
  assert.ok(
    lines.some((l) => l.includes('attempt stamped') && l.includes('source:')),
    `expected the light tier to name the attempt stamp's source, got:\n${lines.join('\n')}`
  );

  // And what the DB holds after that tick is held in every following hour,
  // instead of starting another Puppeteer crawl at 31h, 32h, 33h…
  const afterFailure = { ...broken, leoRefreshLastAttempt: new Date(OFF_SLOT) };
  for (let h = 1; h <= 19; h++) {
    assert.equal(isDueNow(afterFailure, OFF_SLOT + h * HOUR), false, `h+${h} must be held`);
  }
});

// --- the overlap the re-entrancy flag cannot see (LEO-172) -------------------

test('an entity a manual crawl already holds is skipped, with neither stamp written', async () => {
  rescrapeCalls = 0;
  holdCrawl = false;
  entityUpdates = [];
  enabledEntities = [entity({ domain: 'held.example.com' })];

  // What an owner pressing Rescrape in the dashboard leaves behind for as long
  // as that crawl runs. The tick's own flag says nothing about it.
  const manual = registry.begin('held.example.com', {
    url: 'https://held.example.com', name: 'Held', mode: 'force', source: 'manual',
  });
  assert.equal(manual.ok, true);

  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  let result;
  try {
    result = await runHourlyTick(fakeIo(), AT_SLOT);
  } finally {
    console.log = realLog;
  }

  // The entity WAS due — this is a skip at the claim, not a scheduling decision.
  assert.equal(result.due, 1);
  assert.equal(rescrapeCalls, 0, 'no second crawl over the same URLs');
  // Neither stamp: a skip is not an attempt. Stamping would hold the entity for
  // the whole gap guard over a refresh that never happened (LEO-126).
  assert.deepEqual(attemptedDomains(), [], 'leoRefreshLastAttempt must not be stamped');
  assert.deepEqual(stampedDomains(), [], 'leoRefreshLastRun must not be stamped');
  // And the manual crawl is still registered — the refused tick released nothing.
  assert.equal(registry.isActive('held.example.com'), true);
  assert.equal(registry.list()[0].source, 'manual');
  // The light tier has to name who is holding it, or a 3am skip looks arbitrary.
  assert.ok(
    lines.some((l) => l.includes('held.example.com') && l.includes('manual')),
    `expected a skip line naming the manual crawl, got:\n${lines.join('\n')}`
  );

  manual.release();
});

test('once the manual crawl releases, the next tick refreshes the entity normally', async () => {
  rescrapeCalls = 0;
  holdCrawl = false;
  entityUpdates = [];
  // Still unstamped from the skipped tick, so the hour match claims it again.
  enabledEntities = [entity({ domain: 'freed.example.com' })];

  const manual = registry.begin('freed.example.com', { mode: 'full', source: 'manual' });
  const skipped = await runHourlyTick(fakeIo(), AT_SLOT);
  assert.equal(skipped.due, 1);
  assert.equal(rescrapeCalls, 0);

  manual.release();
  const after = await runHourlyTick(fakeIo(), AT_SLOT);
  assert.equal(after.due, 1, 'nothing was stamped, so it is still due');
  assert.equal(rescrapeCalls, 1, 'and this time it crawls');
  assert.deepEqual(stampedDomains(), ['freed.example.com']);
  assert.equal(registry.isActive('freed.example.com'), false, 'released on the way out');
});
