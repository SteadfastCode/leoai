// Active-scrape registry — the one place that knows a crawl is in flight (LEO-078).
//
// `GET /scrape/active` used to read a Map private to routes/scrape.js, written
// only by that file's own manual scrape and rescrape handlers. services/
// leoRefresh.js could not reach it, so for the whole of a nightly rescrape —
// minutes for a small site, ~7 for a 534-page shop — the endpoint answered `[]`.
// Two things read it and both were lied to: the dashboard showed no crawl
// running, and the routine's own merge gate (`deferIf: GET /scrape/active
// non-empty`, see "Blackout" in ops/leo-nightly/RUNBOOK.md) let a merge trigger
// a Railway redeploy mid-crawl. Progressive per-URL saves mean chunks are never
// absent, but the container dies with a partial snapshot, no `scrape_complete`,
// and a `lastScrapedAt` that was never written.
//
// So the Map moves here and BOTH callers write it. `source` ('manual' |
// 'leorefresh') rides alongside the existing { url, name, startedAt, mode }, so
// a reader can tell an owner-triggered crawl from the unattended one.
//
// Deliberately in-process. Railway runs ONE instance, so a module-level Map is
// the whole truth; a Mongo-backed registry is a separate decision with its own
// staleness problem (who clears an entry whose process died?) and is out of
// scope here. A restart therefore forgets an in-flight crawl — the same
// blindness the old Map had, unchanged by this item.
//
// `begin` on a domain already registered REFUSES (LEO-172). It used to fold the
// duplicate into the existing entry and hand it back, which kept `startedAt`
// honest but let both crawls run: `end(domain)` is a single delete, so whichever
// finished first cleared the entry while the other was still fetching, and
// `/scrape/active` answered `[]` mid-crawl — the exact blindness this file
// exists to remove. Overlap needed nothing exotic: LeoRefresh fires on the hourly
// tick and nothing stopped an owner pressing Rescrape inside that window. Both
// crawls then wrote Chunk and ScrapedPage rows for the same URLs, and the
// per-URL insert-before-delete that keeps chunks continuous for ONE crawl gives
// no ordering between two — whichever deleted last removed rows the other had
// just inserted — while both paid full Puppeteer and embedding cost for the same
// pages.
//
// So `begin` returns a claim, `{ ok, reason, holder, release }`, and the caller
// must look at it:
//   * ok: true  — the claim is yours, `holder` is your entry, `release()` clears it
//   * ok: false — `holder` is the crawl already registered (its `source` and
//                 `startedAt` are what the 409 reports), and `release()` is a
//                 no-op that returns false
// A refused caller therefore cannot clear the holder's entry even if it runs a
// `finally` that releases — the invariant being that `end()` never clears an
// entry another in-flight crawl still depends on. `release()` carries the entry
// it claimed, not just the domain, so a double release after the holder has
// finished and a LATER crawl has registered clears nothing either.
//
// Who refuses, and what they do about it, is the caller's business: routes/
// scrape.js answers 409 with the holder's source and startedAt so the dashboard
// can say which crawl is in the way, and leoRefresh.js skips the entity for that
// tick WITHOUT stamping leoRefreshLastAttempt or leoRefreshLastRun, so its
// catch-up arm picks the entity up again rather than treating the skip as a run
// (see LEO-126 for why that stamp decides).
//
// Debug tiers — SCRAPE_REGISTRY_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per begin and per end, naming the domain AND the
//                   source that made the change, plus a REFUSED begin (naming
//                   both the refused source and the source holding the entry),
//                   an end for a domain that was never registered, and an end
//                   whose claim is not the entry registered now
//   normal          adds how many crawls are registered after the change
//   verbose         adds the entry's url, mode and startedAt
// This runs away from a human, so the light tier always says WHO changed the
// registry, not just that it changed.
//
// Unit- and route-tested in backend/test/scrape-registry.test.js.

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.SCRAPE_REGISTRY_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[ScrapeRegistry] ${message}`);
}

function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

// domain → { url, name, startedAt, mode, source }
const active = new Map();

// A refused claim: nothing was registered, `holder` is whoever holds the domain
// (null when the domain itself was missing), and releasing it clears nothing.
function refusal(reason, holder) {
  return { ok: false, reason, holder, release: () => false };
}

/**
 * Claim a domain for a crawl about to start.
 *
 * Returns `{ ok, reason, holder, release }` — see the header. `ok: false` means
 * this crawl MUST NOT start: another one is already registered for the domain,
 * and `holder` describes it. `startedAt` is stamped here so every reader of the
 * registry sees one clock. An absent `source` means 'manual', the only writer
 * before the registry existed; anything else is recorded as given rather than
 * relabelled.
 */
function begin(domain, info = {}) {
  const source = info.source || 'manual';
  if (!domain) {
    debug('light', `begin from ${source} refused — no domain was given`);
    return refusal('no-domain', null);
  }

  const existing = active.get(domain);
  if (existing) {
    debug('light', `${domain}: begin from ${source} REFUSED — a crawl registered by ${existing.source} (mode ${existing.mode || 'unknown'}) has been running since ${existing.startedAt.toISOString()}`);
    debug('normal', `${active.size} crawl(s) registered; this domain keeps the one it had`);
    return refusal('already-running', existing);
  }

  const entry = {
    url: info.url || null,
    name: info.name || null,
    startedAt: new Date(),
    mode: info.mode || null,
    source,
  };
  active.set(domain, entry);

  debug('light', `${domain}: crawl registered by ${source} (mode ${entry.mode || 'unknown'})`);
  debug('normal', `${active.size} crawl(s) registered`);
  debug('verbose', `${domain}: url=${entry.url} startedAt=${entry.startedAt.toISOString()}`);
  return { ok: true, reason: 'registered', holder: entry, release: () => end(domain, entry) };
}

/**
 * Clear a domain's entry. A domain that is not registered is a no-op — callers
 * invoke this from a `finally`, and a throw before `begin` must not become a
 * second failure. Returns whether an entry was actually removed.
 *
 * `claim` is the entry the caller believes it registered (LEO-172). When given,
 * the delete only happens if that is still the entry registered now: a stale
 * release — the holder finishing, a later crawl registering, then something
 * releasing the holder's claim a second time — clears nothing. Omitting it keeps
 * the unconditional clear, which is what an administrative reset wants.
 */
function end(domain, claim) {
  const entry = domain ? active.get(domain) : null;
  if (!entry) {
    debug('light', `${domain || '(no domain)'}: end ignored — no crawl was registered`);
    return false;
  }
  if (claim && entry !== claim) {
    debug('light', `${domain}: end ignored — the claim being released is not the crawl registered now (registered by ${entry.source} at ${entry.startedAt.toISOString()})`);
    return false;
  }

  active.delete(domain);
  debug('light', `${domain}: crawl cleared, registered by ${entry.source}, ran ${formatDuration(Date.now() - entry.startedAt.getTime())}`);
  debug('normal', `${active.size} crawl(s) still registered`);
  return true;
}

/**
 * Every crawl in flight, each with its domain folded in — the `GET
 * /scrape/active` response body. Shape is the old route's, plus `source`.
 */
function list() {
  return [...active.entries()].map(([domain, info]) => ({ domain, ...info }));
}

/** Whether a crawl is registered for this domain right now. */
function isActive(domain) {
  return !!domain && active.has(domain);
}

module.exports = { begin, end, list, isActive };
