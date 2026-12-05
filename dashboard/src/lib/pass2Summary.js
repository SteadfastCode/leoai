// The Pass 2 (Puppeteer) line for the scrape feed (LEO-146).
//
// A crawl's chunk count can look perfectly healthy while every JS-rendered page
// quietly fell back to plain HTML — which is exactly what happened on Railway on
// 2026-11-14, when all ~25 Puppeteer fallbacks timed out and the run still
// reported success because the site's plain HTML was good enough. This renders
// the backend's `summary.puppeteer` tally so that failure is visible.
//
// Tolerates a summary from a backend older than this dashboard (no `puppeteer`
// key at all) and a cached socket payload from one: both render nothing rather
// than "0 pages" or an error. It also tolerates a tally collected before
// LEO-151, which could carry failures with `attempted` still 0 — see pass2Stats.

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0)

export function pass2Stats(summary) {
  const p = summary?.puppeteer
  if (!p || typeof p !== 'object') return null
  const failed = num(p.failed)
  // Floor `attempted` at `failed` (LEO-151). Every failure is by definition a
  // page that needed JS rendering, so `failed` can never exceed the real
  // attempted — but a tally collected before LEO-151 can report fewer: the
  // backend counted the attempt inside navigate(), while the caller recorded
  // failures that happened BEFORE navigate ran (a Chromium too wedged to open a
  // page). The collector no longer does that, yet runs already stored on
  // entity.lastScrape.puppeteer still read that way, and `attempted <= 0` below
  // is what hid them completely — the one case this line exists to show. Note
  // the floor is `failed` alone and not rendered + failed, which would
  // double-count a page that rendered and then failed further down.
  const attempted = Math.max(num(p.attempted), failed)
  if (attempted <= 0) return null
  return {
    attempted,
    rendered: num(p.rendered),
    salvaged: num(p.salvaged),
    failed,
    failures: Array.isArray(p.failures) ? p.failures : [],
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

// "12 pages needed JS rendering — 12 rendered" plus, only when they are non-zero,
// the salvaged and failed counts. Returns '' when there is nothing to say.
export function pass2Line(summary) {
  const s = pass2Stats(summary)
  if (!s) return ''
  let line = `${plural(s.attempted, 'page')} needed JS rendering — ${s.rendered} rendered`
  if (s.salvaged) line += ` (${s.salvaged} after a slow load)`
  line += s.failed
    ? `, ${s.failed} could not be rendered and fell back to plain HTML`
    : ', none failed'
  return line
}
