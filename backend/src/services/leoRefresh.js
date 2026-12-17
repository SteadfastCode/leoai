// LeoRefresh — the hourly scheduler tick (daily/weekly re-scrape per entity),
// plus the handoff follow-up, digest and retention ticks that ride the same cron.
//
// The due calculation (LEO-077). `isDueNow` used to be a bare equality on the
// UTC hour, and its only caller is one `cron.schedule('0 * * * *')` fire. Miss
// that single fire — a container restart spanning the hour, and Railway
// redeploys on every merge — and a `daily` entity waited another 24 hours, a
// `weekly` one another 7 days, with nothing logged and nothing emitted. So the
// predicate now has a catch-up arm, the same shape as `digestDue` in
// unansweredDigest.js: due when the scheduled hour matches, OR when
// leoRefreshLastRun is older than a catch-up window, and never inside an
// elapsed-gap guard that makes a second run in the same period impossible.
//
// Consequence, deliberately accepted: a caught-up refresh starts OUTSIDE the
// entity's chosen hour, once, and a run of back-to-back misses drifts by the
// difference between the catch-up window and the period (2h/day) until the
// scheduled hour comes back within reach. Roughly-on-time beats silently
// skipped; double-crawling an entity is the one thing the guard will not allow.
//
// An entity that has never refreshed OR attempted is not caught up — it has
// missed nothing, and a crawl the instant LeoRefresh is switched on is not what
// the hour setting means. It waits for its scheduled hour.
//
// What the windows are measured FROM (LEO-126). Both arms used to read
// leoRefreshLastRun, which is only written when a refresh succeeds, so a crawl
// that threw left the previous stamp in place: once that stamp aged past the
// catch-up window the entity was due again in EVERY hour (26h, 27h, 28h…) and
// one failed daily refresh became an indefinite hourly re-crawl at full
// Puppeteer + embedding cost — against a site that was already failing. The
// windows now measure from the later of leoRefreshLastRun and
// leoRefreshLastAttempt, the latter stamped when a refresh STARTS, so a failed
// or killed crawl waits for its next scheduled hour exactly as it did before
// the catch-up arm existed. Nothing changes for a healthy entity: its success
// stamp is always the later of the two.
//
// The cadence cap (LEO-134). Weekly is the default everywhere now, and an
// entity that is enabled WITHOUT a leoRefreshSubscriptionId — a superadmin
// comping it rather than Stripe paying for it — is held to the weekly windows
// even when its stored frequency says daily. Every entity in the database is a
// site that never agreed to be crawled, so the free cadence is the gentle one;
// the stored preference is untouched and takes effect if a subscription starts.
//
// `isDueNow` / `refreshDecision` / `effectiveSchedule` are pure (no DB, no clock
// of their own) so the whole matrix is unit-testable directly — see
// backend/test/leo-refresh-due.test.js.
//
// Debug tiers — LEO_REFRESH_LOG_LEVEL = off | light | normal | verbose:
//   light (default) one line per entity decision, naming the REASON it was
//                   taken or held — hour match, catch-up after N hours, gap
//                   guard, disabled — and every skip: the tick-level re-entrancy
//                   flag, and a refresh refused because another crawl already
//                   holds the domain (LEO-172), which names the source holding it
//   normal          adds the tick-level counts (enabled vs due)
//   verbose         adds the raw schedule + last-run stamp each decision read
// This runs away from a human, so the light tier always says the SOURCE of a
// refresh, not just that one started.

const cron = require('node-cron');
const Entity = require('../models/Entity');
const ScrapedPage = require('../models/ScrapedPage');
const Conversation = require('../models/Conversation');
const { rescrapeSite } = require('./scraper');
const { persistRescrapeResult } = require('./scrapePersist');
const scrapeRegistry = require('./scrapeRegistry');
const { makeBroadcastIo } = require('../utils/broadcastIo');
const { sendHandoffFollowUpNotification } = require('./notifications');
const { reminderDue } = require('./handoff');
const { runUnansweredDigestTick } = require('./unansweredDigest');
const { runWeeklyDigestTick } = require('./weeklyDigest');
const { runRetentionSweepTick } = require('./retention');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Mirrors the Entity model default, used when leoRefreshHour is absent or junk.
const DEFAULT_HOUR_UTC = 3;

// Elapsed-time guards, deliberately under the nominal period so a tick landing
// a little early (clock skew) still refreshes, while a replayed fire inside the
// same scheduled hour — or a catch-up immediately after a real run — is always
// inside the guard and can never double-crawl. The schedule is UTC throughout.
const DAILY_MIN_GAP_MS = 20 * HOUR_MS;
const WEEKLY_MIN_GAP_MS = 6 * DAY_MS;

// How stale leoRefreshLastRun must be before a tick in ANY hour takes the
// refresh, because the scheduled hour was evidently missed. Set past the period
// (26h / 8d) so a healthy entity is always claimed by its own hour first and
// the catch-up arm only ever fires after something actually went wrong.
const DAILY_CATCHUP_MS = 26 * HOUR_MS;
const WEEKLY_CATCHUP_MS = 8 * DAY_MS;

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.LEO_REFRESH_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[LeoRefresh] ${message}`);
}

function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

// Gaps in this file are hours-to-days, so one rounded unit is the readable form.
function formatGap(ms) {
  const hours = ms / HOUR_MS;
  if (hours < 48) return `${Math.round(hours * 10) / 10}h`;
  return `${Math.round((hours / 24) * 10) / 10}d`;
}

function formatHour(hour) {
  return `${String(hour).padStart(2, '0')}:00 UTC`;
}

// null means "no usable stamp" — which includes an unreadable one: a decision
// made from a NaN would compare false against every window and wedge the entity
// out of the schedule entirely, the exact failure LEO-077 existed to fix.
function stampMs(raw) {
  if (!raw) return null;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * The stamp the windows are measured from, and WHICH field it came from
 * (LEO-126): `{ at, source }`, source one of 'run' | 'attempt' | 'never'.
 *
 * `leoRefreshLastRun` is written only on success; `leoRefreshLastAttempt` is
 * written when a refresh starts, succeed or not. Taking the later of the two
 * means a crawl that threw — Puppeteer refusing to launch, the site down hard,
 * a Mongo error in persistRescrapeResult — or one the container killed
 * mid-flight still holds the entity for the same gap a success would, instead
 * of leaving a stale success stamp that the catch-up arm re-reads every hour.
 *
 * On the healthy path the success stamp is written after the attempt stamp, so
 * `source` is 'run' and nothing about a working entity's schedule changes.
 */
function scheduleStamp(entity) {
  const run = stampMs(entity?.leoRefreshLastRun);
  const attempt = stampMs(entity?.leoRefreshLastAttempt);
  if (run === null && attempt === null) return { at: null, source: 'never' };
  if (run === null || (attempt !== null && attempt > run)) return { at: attempt, source: 'attempt' };
  return { at: run, source: 'run' };
}

/**
 * The cadence this entity actually runs at, and why (LEO-134).
 *
 * Two rules, both pointing the same way — nothing gets crawled more often than
 * weekly unless somebody is paying for it:
 *   * an absent, null or unrecognised `leoRefreshFrequency` reads as weekly.
 *     It used to read as daily (`=== 'weekly'` with no else), so a document
 *     predating the field, or one written with an explicit null, silently got
 *     the heavier schedule — the opposite of the safe default.
 *   * 'daily' on a COMPED entity — enabled with no leoRefreshSubscriptionId,
 *     which is what a superadmin switch produces — is capped to weekly. The
 *     stored value is left alone: the owner's preference is kept for the day a
 *     subscription starts, and this only decides which windows apply now.
 *
 * `capped` is what the light-tier log line names, so a held daily refresh says
 * WHY it is on the weekly gap rather than just reporting a weekly gap.
 */
function effectiveSchedule(entity) {
  const e = entity || {};
  const requested = e.leoRefreshFrequency === 'daily' ? 'daily' : 'weekly';
  const comped = !e.leoRefreshSubscriptionId;
  const capped = requested === 'daily' && comped;
  return { requested, frequency: capped ? 'weekly' : requested, capped, comped };
}

/**
 * Why this entity is (or is not) due right now:
 * `{ due, reason, detail, frequency, requestedFrequency, capped, sinceSource }`.
 * Pure — `now` is injected, nothing is read from the DB. `reason` is a stable
 * slug for logs and tests; `detail` is the human half of the light-tier line;
 * `sinceSource` names the field the elapsed time was measured from (LEO-126).
 */
function refreshDecision(entity, now = Date.now()) {
  const schedule = effectiveSchedule(entity);
  const activity = scheduleStamp(entity);
  return {
    ...dueDecision(entity, now, schedule, activity),
    frequency: schedule.frequency,
    requestedFrequency: schedule.requested,
    capped: schedule.capped,
    sinceSource: activity.source,
  };
}

function dueDecision(entity, now, schedule, activity) {
  const e = entity || {};
  if (!e.leoRefreshEnabled) {
    return { due: false, reason: 'disabled', detail: 'LeoRefresh is off for this entity' };
  }

  const hour = Number.isInteger(e.leoRefreshHour) && e.leoRefreshHour >= 0 && e.leoRefreshHour <= 23
    ? e.leoRefreshHour
    : DEFAULT_HOUR_UTC;
  const weekly = schedule.frequency === 'weekly';
  // Said once here so every window message below can explain a capped entity.
  const because = schedule.capped
    ? ' (daily was asked for, but this entity has no LeoRefresh subscription, so it is held to weekly)'
    : '';
  const gapMs = weekly ? WEEKLY_MIN_GAP_MS : DAILY_MIN_GAP_MS;
  const catchUpMs = weekly ? WEEKLY_CATCHUP_MS : DAILY_CATCHUP_MS;

  const nowHour = new Date(now).getUTCHours();
  const onSchedule = nowHour === hour;
  const { at: last, source } = activity || scheduleStamp(e);

  if (last === null) {
    return onSchedule
      ? { due: true, reason: 'first-run', detail: `never refreshed, and ${formatHour(nowHour)} is its scheduled hour` }
      : { due: false, reason: 'awaiting-first-slot', detail: `never refreshed; holding for ${formatHour(hour)} (now ${formatHour(nowHour)})` };
  }

  // Names the FIELD every window message below is measured from, so a hold is
  // never reported without saying what it is waiting on (LEO-126). A refresh
  // that started and never stamped a success is the whole reason the entity is
  // being held, and the log line has to say so or the hold looks arbitrary.
  const stamp = source === 'attempt'
    ? 'last attempt (started, never finished — it failed or the process died mid-crawl)'
    : 'last run';

  const elapsed = now - last;
  if (elapsed < 0) {
    return { due: false, reason: 'future-stamp', detail: `${stamp} is stamped ${formatGap(-elapsed)} in the future (clock skew) — holding off rather than risk a double crawl` };
  }
  if (elapsed < gapMs) {
    return { due: false, reason: 'gap-guard', detail: `${stamp} ${formatGap(elapsed)} ago, inside the ${formatGap(gapMs)} ${weekly ? 'weekly' : 'daily'} gap guard${because}` };
  }
  if (onSchedule) {
    return { due: true, reason: 'hour-match', detail: `${formatHour(nowHour)} is its scheduled hour; ${stamp} ${formatGap(elapsed)} ago` };
  }
  if (elapsed >= catchUpMs) {
    return { due: true, reason: 'catch-up', detail: `catch-up after ${formatGap(elapsed)} since ${stamp} — its ${formatHour(hour)} slot was missed and the ${formatGap(catchUpMs)} window has passed${because}` };
  }
  return { due: false, reason: 'off-schedule', detail: `${formatHour(nowHour)} is not its ${formatHour(hour)} slot, and ${stamp} ${formatGap(elapsed)} ago is inside the ${formatGap(catchUpMs)} catch-up window${because}` };
}

/** Boolean half of refreshDecision. `now` is injected so this stays testable. */
function isDueNow(entity, now = Date.now()) {
  return refreshDecision(entity, now).due;
}

// The scrape_complete payload for one refresh, built from the crawl's result and
// what persistRescrapeResult actually wrote.
//
// Pure, and exported ONLY so its shape is unit-testable (see
// backend/test/leo-refresh-summary.test.js). This object is the entire record an
// unattended refresh leaves in the dashboard: it is emitted to the Crawls feed
// and nowhere else, so a field this builder forgets is a field the 03:00 runs
// simply do not report. LEO-150 was exactly that — `puppeteer` was added to
// routes/scrape.js's rescrape summary and never to this one, so the Pass 2
// tally existed only for a manually triggered scrape. A test over the shape is
// cheaper than noticing the omission in a 3am log six weeks later.
function buildRefreshSummary(result = {}, persisted = {}) {
  const changed = result.changedUrls || [];
  const unchanged = result.unchangedUrls || [];
  return {
    success: true,
    mode: 'rescrape',
    source: 'leorefresh',
    pagesChecked: changed.length + unchanged.length,
    pagesChanged: persisted.pagesChanged,
    pagesUnchanged: unchanged.length,
    chunksUpdated: persisted.chunksUpdated,
    // The dashboard's "Not learned" section reads these off scrape_complete, so a
    // nightly refresh reports its lost URLs exactly as a manual rescrape does (LEO-056).
    skippedUrls: result.skippedUrls || [],
    failedUrls: persisted.failedUrls,
    // What robots.txt would have excluded (LEO-071). Reported, not acted on —
    // unless this entity has crawlSettings.honorRobots on.
    robotsDisallowed: persisted.robotsDisallowed,
    // Pass 2 tally (LEO-146, carried here by LEO-150): how many pages needed JS
    // rendering and how many could not be rendered. `null` rather than absent
    // when the crawl reports none, matching routes/scrape.js — the dashboard's
    // pass2Line() renders nothing for both.
    puppeteer: result.puppeteer || null,
    durationMs: result.durationMs,
    durationFormatted: formatDuration(result.durationMs),
  };
}

async function runRefreshForEntity(entity, io) {
  const domain = entity.domain;
  const url = `https://${domain}`;

  // Make this crawl visible on GET /scrape/active for as long as it runs
  // (LEO-078). Before this, the endpoint only ever saw a manual scrape, so the
  // dashboard showed no crawl in flight and the routine's merge gate let a
  // deploy restart the container mid-rescrape. Released in `finally`, so a
  // thrown rescrape can never wedge the gate shut.
  //
  // The claim can be REFUSED (LEO-172): the hourly tick is not the only way a
  // crawl starts, and an owner pressing Rescrape in the dashboard can already
  // be mid-flight on this domain. Two crawls over the same URLs delete each
  // other's freshly inserted chunks and pay twice for the same Puppeteer renders.
  const claim = scrapeRegistry.begin(domain, { url, name: entity.name, mode: 'rescrape', source: 'leorefresh' });
  if (!claim.ok) {
    const holder = claim.holder;
    // Nothing is stamped here — not leoRefreshLastAttempt, not leoRefreshLastRun.
    // A skip is not an attempt: stamping either would hold the entity for the
    // full gap guard and the catch-up arm would read a refresh that never
    // happened as one that did (LEO-126). Unstamped, this entity comes up due
    // again on the next tick, by which time the crawl in the way has finished.
    console.log(`[LeoRefresh] Skipping ${domain} — a ${holder.source} crawl has been running on it since ${holder.startedAt.toISOString()}`);
    debug('light', `${domain}: refresh refused — source: a ${holder.mode || 'unknown'}-mode crawl registered by ${holder.source}, still in flight; neither stamp written, so this entity is due again next tick`);
    return;
  }

  console.log(`[LeoRefresh] Starting rescrape for ${domain}`);

  try {
    // Stamped BEFORE the crawl, not after it (LEO-126). The due calculation
    // measures its gap guard and catch-up window from the later of this and
    // leoRefreshLastRun, so a crawl that throws — or one a Railway redeploy
    // kills mid-flight, which writes no stamp at all from the catch block —
    // still holds this entity until its next scheduled hour instead of coming
    // up due in every hour from here on. leoRefreshLastRun below stays the
    // success-only stamp the dashboard shows as "Last run".
    await Entity.findOneAndUpdate({ domain }, { leoRefreshLastAttempt: new Date() });
    debug('light', `${domain}: attempt stamped — source: a refresh is starting; this stamp is what holds the schedule if the crawl never finishes`);

    const storedPages = await ScrapedPage.find({ domain });
    const broadcastedIo = makeBroadcastIo(io, domain);
    // LEO-141 — previous crawl's site-wide fingerprints + cached Pass-1 selectors
    const opts = { io: broadcastedIo, domain, crawlSettings: entity.crawlSettings || {}, siteChrome: entity.siteChrome || null };
    const result = await rescrapeSite(url, storedPages, opts);

    // Single shared persistence path with routes/scrape.js (LEO-027). Before the
    // extraction this branch ignored thin group chunks entirely and never wrote a
    // ScrapeSnapshot, so a bad nightly refresh had no restore path.
    const { pagesChanged, chunksUpdated, failedUrls, robotsDisallowed } = await persistRescrapeResult({
      domain,
      result,
      io: broadcastedIo,
    });

    await Entity.findOneAndUpdate({ domain }, { lastScrapedAt: new Date(), leoRefreshLastRun: new Date() });

    const summary = buildRefreshSummary(result, { pagesChanged, chunksUpdated, failedUrls, robotsDisallowed });

    io.to(`domain:${domain}`).emit('scrape_complete', summary);
    const lost = (summary.failedUrls?.length || 0) + (summary.skippedUrls?.length || 0);
    const pass2 = summary.puppeteer;
    // Pass 2 named on the one line a refresh always logs (LEO-150): a crawl in
    // which every render fell back to plain HTML has the same page and chunk
    // counts as a clean one, so the counts alone never say the KB thinned.
    const rendering = pass2 && pass2.attempted
      ? `, ${pass2.rendered}/${pass2.attempted} JS pages rendered${pass2.failed ? ` (${pass2.failed} fell back to plain HTML)` : ''}`
      : '';
    console.log(`[LeoRefresh] Done ${domain} — ${summary.pagesChanged} pages changed in ${summary.durationFormatted}${lost ? `, ${lost} not learned` : ''}${rendering}`);
  } catch (err) {
    // The attempt stamp above is already written, so this entity now waits for
    // its next scheduled hour rather than retrying every hour (LEO-126).
    console.error(`[LeoRefresh] Failed for ${domain}:`, err.message);
    io.to(`domain:${domain}`).emit('scrape_complete', { success: false, source: 'leorefresh', error: err.message });
  } finally {
    claim.release();
  }
}

// In-process re-entrancy flag. The cron fires on the hour and a crawl can
// outlast one: the sequential loop below only prevents parallel runs WITHIN a
// tick, so without this the next fire would start a second Puppeteer +
// embedding pass over the same entity while the first was still mid-flight.
// One process, one tick — a second container would need a DB lock, which is
// out of scope here (Railway runs one).
let tickInFlight = false;

async function runHourlyTick(io, now = Date.now()) {
  if (tickInFlight) {
    debug('light', 'tick skipped — re-entrancy: the previous tick is still running');
    return { ran: false, reason: 'in-flight', due: 0 };
  }

  tickInFlight = true;
  try {
    const nowUtcHour = new Date(now).getUTCHours();
    const entities = await Entity.find({ leoRefreshEnabled: true });

    const due = [];
    for (const entity of entities) {
      const decision = refreshDecision(entity, now);
      debug('light', `${entity.domain}: ${decision.due ? 'due' : 'not due'} — ${decision.reason}: ${decision.detail}`);
      // The cap is a change the entity did not ask for, so the light tier names
      // its SOURCE on its own line — the hour-match arm has no room to say it.
      if (decision.capped) {
        debug('light', `${entity.domain}: cadence held to weekly — source: leoRefreshEnabled with no leoRefreshSubscriptionId (comped), requested ${decision.requestedFrequency}`);
      }
      debug('verbose', `${entity.domain}: frequency=${decision.frequency}${decision.capped ? ` (requested ${decision.requestedFrequency})` : ''} hour=${entity.leoRefreshHour ?? DEFAULT_HOUR_UTC} lastRun=${entity.leoRefreshLastRun ? new Date(entity.leoRefreshLastRun).toISOString() : 'never'} lastAttempt=${entity.leoRefreshLastAttempt ? new Date(entity.leoRefreshLastAttempt).toISOString() : 'never'} measuredFrom=${decision.sinceSource}`);
      if (decision.due) due.push(entity);
    }

    debug('normal', `${entities.length} enabled, ${due.length} due at UTC hour ${nowUtcHour}`);
    if (due.length === 0) return { ran: true, reason: 'none-due', due: 0 };

    console.log(`[LeoRefresh] ${due.length} entities due at UTC hour ${nowUtcHour}`);

    // Sequential — Puppeteer + embedding is resource-intensive; no parallel runs
    for (const entity of due) {
      await runRefreshForEntity(entity, io);
    }

    console.log('[LeoRefresh] Tick complete');
    return { ran: true, reason: 'refreshed', due: due.length };
  } finally {
    tickInFlight = false;
  }
}

async function runHandoffFollowUpTick() {
  // Find conversations with an unresolved handoff that have already been notified once
  // (lastHandoffNotifiedAt set) and are overdue for a follow-up.
  const pendingConvos = await Conversation.find({
    handoffPending: true,
    lastHandoffNotifiedAt: { $ne: null, $exists: true },
  }).lean();

  if (!pendingConvos.length) return;

  // Group by domain so we fetch each entity once
  const domainMap = new Map();
  for (const c of pendingConvos) {
    if (!domainMap.has(c.domain)) domainMap.set(c.domain, []);
    domainMap.get(c.domain).push(c);
  }

  for (const [domain, convos] of domainMap) {
    const entity = await Entity.findOne({ domain }).lean();
    if (!entity) continue;

    for (const convo of convos) {
      if (!reminderDue(entity, convo)) continue;

      // Atomic update to prevent duplicate sends on concurrent runs; the
      // reminder counter increments in the same operation so the cap can
      // never be outrun by concurrent ticks.
      const updated = await Conversation.findOneAndUpdate(
        { _id: convo._id, lastHandoffNotifiedAt: convo.lastHandoffNotifiedAt },
        { $set: { lastHandoffNotifiedAt: new Date() }, $inc: { handoffReminderCount: 1 } }
      );
      if (!updated) continue; // another process beat us to it

      console.log(`[HandoffFollowUp] Sending reminder for ${domain}, conversation ${convo._id}`);
      sendHandoffFollowUpNotification({
        entity,
        conversationId: convo._id,
        sessionToken: convo.sessionToken,
        pendingQuestions: (convo.pendingQuestions || []).map((q) => q.text),
      }).catch((err) => console.error(`[HandoffFollowUp] Notification failed for ${domain}:`, err.message));
    }
  }
}

function startLeoRefreshScheduler(io) {
  // Run at the top of every hour, check which entities are due
  cron.schedule('0 * * * *', () => {
    console.log('[LeoRefresh] Hourly tick');
    runHourlyTick(io).catch((err) => console.error('[LeoRefresh] Unexpected error:', err));
    runHandoffFollowUpTick().catch((err) => console.error('[HandoffFollowUp] Unexpected error:', err));
    runUnansweredDigestTick().catch((err) => console.error('[UnansweredDigest] Unexpected error:', err));
    // Weekly inside, no-op unless an entity's own day+hour matches (LEO-042)
    runWeeklyDigestTick().catch((err) => console.error('[WeeklyDigest] Unexpected error:', err));
    // Daily inside, no-op in every other hour (LEO-043)
    runRetentionSweepTick().catch((err) => console.error('[Retention] Unexpected error:', err));
  });

  console.log('[LeoRefresh] Scheduler started — checks every hour for entities due to refresh');
}

module.exports = {
  startLeoRefreshScheduler,
  runHourlyTick,
  buildRefreshSummary,
  isDueNow,
  refreshDecision,
  effectiveSchedule,
  DAILY_MIN_GAP_MS,
  WEEKLY_MIN_GAP_MS,
  DAILY_CATCHUP_MS,
  WEEKLY_CATCHUP_MS,
};
