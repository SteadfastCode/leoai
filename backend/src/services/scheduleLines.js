// Short schedule lines (LEO-143).
//
// Schedules, service times and business hours are published as RUNS OF SHORT
// LINES inside a single block — one <br>-separated line per entry in one
// WordPress/Elementor text-editor widget, or one <span> per line in the same
// <p>. extractStructuredText turns each <br> into a single '\n', the paragraph
// pipeline then split on /\n+/, and keepPara's 20-char floor killed every line
// that happened to be short. Measured on campcalvary.com/camps/mr/ (the Men's
// Retreat schedule): "7:00 Dinner", "8:15 SESSION #1", "8:45 SESSION #2",
// "10:00 Break", "11:00 SESSION #3", "3:45 SESSION #4" and "5:00 Dinner" were
// all dropped while the longer "1:00 Free Time Activities…" survived, so the
// stored schedule read as all free time and no sessions.
//
// Two independent fixes, both needed:
//
//   toParagraphs()  replaces `text.split(/\n+/)` at every paragraph call site.
//                   It splits BLOCKS on blank lines exactly as before, but
//                   within a block a run of consecutive short lines that
//                   carries a schedule signal is joined into ONE paragraph,
//                   one line each. A schedule then survives chunking as a
//                   single unit instead of as a scatter of fragments.
//
//   isScheduleLine() a line holding a clock time, a meridiem time, a weekday,
//                   a month/date or a price is kept by keepPara whatever its
//                   length. This is what saves a short line that sits alone
//                   between two long ones, where there is no run to join.
//
// Nav and footer chrome stays excluded exactly as it is today, by these
// deliberate narrowings:
//
//   * The run-join gate, tightened by LEO-153. Nav menus are runs of short
//     lines too, and Puppeteer's innerText separates sibling blocks with a
//     single '\n' — unlike the cheerio path, where every block boundary is a
//     blank line AND nav/header/footer are removed outright before extraction.
//     A whole header menu therefore arrives here as ONE block of short lines.
//     Requiring merely that SOME line of the run carry a signal was not
//     enough: WEEKDAY_RE and MONTH_RE match ordinary menu wording ("Sunday
//     Services", "May"), so a single menu item folded
//     Home/About/Sunday Services/Give/Events/Contact into one ~46-char
//     paragraph that then cleared keepPara's 20-char floor — chrome that the
//     cheerio path never sees and that was dropped before LEO-143. Four
//     conditions now hold before a run is joined (see joinableRun):
//       1. Its FIRST line carries a signal. Leading chrome is never swallowed;
//          it is emitted one line at a time, exactly as the old split did.
//       2. The run is trimmed back to its LAST signal-carrying line, so
//          trailing chrome — a footer menu sitting under a schedule — stays
//          outside the join.
//       3. At least one line carries a STRONG signal: a clock time, a meridiem
//          time, a slash date or a price. A weekday or a month word is a WEAK
//          signal — enough for keepPara to keep one short line on its own,
//          which is how "Closed Sundays" survives, but never enough on its own
//          to join a run, because that is the wording nav shares.
//       4. At least half the trimmed run's lines carry a signal, so a real
//          schedule cannot drag a block of menu items along between two of its
//          own times.
//   * A joined paragraph is capped at MAX_JOIN_LEN, which is scraper.js's
//     BOILERPLATE_MAX. Paragraphs longer than that bypass cross-page dedup
//     (they are assumed to be real prose), so an uncapped join of a footer
//     hours block would stop deduping and reappear on every page of the site —
//     and with it, one buildHoursChunk per page.
//
// Debug tiers — SCHEDULE_LINES_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per page whose text had a run joined, naming the
//                   SOURCE url that changed and the first line of the first
//                   run — not just that a join happened
//   normal          adds the same for the measurement and dedup call sites,
//                   which re-derive the same paragraphs and would otherwise
//                   quadruple every line
//   verbose         adds every joined run verbatim
//
// Unit-tested in backend/test/schedule-lines.test.js.

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.SCHEDULE_LINES_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[ScheduleLines] ${message}`);
}

// A bare clock time: 7:00, 8:15, 10:45, 12:15. The most common schedule marker
// and the one the pre-existing TIME_RE missed — it required a meridiem.
const CLOCK_RE = /\b\d{1,2}:\d{2}\b/;

// A time with a meridiem, which may have no minutes: "7 pm", "10:45 A.M.".
const MERIDIEM_RE = /\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)/i;

// Weekday words, full and abbreviated, plus the umbrella terms a schedule uses
// in their place. Shaped after hoursChunk.js's DAY_RE but kept separate on
// purpose, so a widening here cannot change which pages produce a standalone
// hours chunk. The trailing s? is the widening that matters: "Closed Sundays"
// is a real 14-char hours line that DAY_RE's \bsunday\b cannot match.
const WEEKDAY_RE = /\b(?:(?:mon|tues?|wednes|wed|thurs|thur|fri|satur|sat|sun)(?:day)?s?|daily|weekdays?|weekends?|every\s?day)\b/i;

// A month name, alone or with a day — "March", "Mar 14", "December 6-8".
const MONTH_RE = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b/i;

// A slash date: 3/14, 03/14/2026. The dashed form is deliberately absent — it
// cannot be told apart from a page range or a numeric list, and a dashed date
// in a schedule carries a month name or a clock time alongside it anyway.
const SLASH_DATE_RE = /\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/;

// A price. Same shape as scraper.js's MONEY_RE, which keepPara already honours;
// repeated here so isScheduleLine answers the item's question on its own.
const PRICE_RE = /[$€£¥]\s*\d[\d.,]*/;

// Heading markers ([H1]/[H2#id]/[H3]) and the [SB] semantic-block marker, which
// ride on the front of a paragraph and must not count toward its length.
const MARKER_PREFIX_RE = /^(?:\[SB\]|\[H[123](?:#[^\]\s]*)?\] )+/;

// Lines at or under this are schedule/list lines rather than prose, and are
// candidates for joining. Above keepPara's 20-char floor on purpose: a run
// mixing "7:00 Dinner" with "8:00 Welcome and Introductions" is one schedule,
// and breaking the run at every line that would have survived on its own would
// leave the short ones stranded as fragments again.
const SHORT_LINE_MAX = 60;

// A run must be at least this many lines. A lone short line is handled by
// isScheduleLine, not by joining it to whatever happens to sit next to it.
const MIN_RUN = 2;

// Cap on a joined paragraph. This is scraper.js's BOILERPLATE_MAX — see the
// dedup note in the header. A longer schedule simply becomes two joined
// paragraphs, which still sit adjacent and in order in the same chunk.
const MAX_JOIN_LEN = 200;

// Consecutive lines carrying no schedule signal that a join may absorb. One is
// a schedule's label line between two of its times; two in a row is a menu.
const MAX_CHROME_GAP = 1;

// How many held-back runs one page's text reports at the verbose tier. A nav
// menu trips the gate once per line as the run window shrinks, so this is a
// log cap, not a limit on how many runs the gate may reject.
const MAX_REJECTED_LOGGED = 5;

// Strip leading [SB]/[H*] markers — for length and heading tests only; the
// returned paragraphs always keep their markers for the downstream pipeline.
function bareText(line) {
  return line.replace(MARKER_PREFIX_RE, '');
}

// A STRONG signal: a clock time, a meridiem time, a slash date or a price —
// the markers the module header means by "none of them says 7:00 pm". Nav and
// footer menus do not carry one; a published schedule carries one per line.
// Only a strong signal can open a join (LEO-153).
function isStrongScheduleLine(line) {
  const bare = bareText(String(line ?? ''));
  return CLOCK_RE.test(bare)
    || MERIDIEM_RE.test(bare)
    || SLASH_DATE_RE.test(bare)
    || PRICE_RE.test(bare);
}

// True when a line carries a time, a date, a weekday or a price, and so must
// be kept whatever its length. Weekday and month words are the WEAK half of
// this test: enough to keep a lone short line ("Closed Sundays"), never enough
// by themselves to join a run — that distinction is isStrongScheduleLine's.
function isScheduleLine(line) {
  const bare = bareText(String(line ?? ''));
  return isStrongScheduleLine(line)
    || WEEKDAY_RE.test(bare)
    || MONTH_RE.test(bare);
}

// A heading is never folded into a run — it is the schedule's label, and
// chunkText splits sections on it.
function isHeading(line) {
  return /^\[H[123](?:#[^\]\s]*)?\] /.test(line);
}

function isShort(line) {
  return !isHeading(line) && bareText(line).length <= SHORT_LINE_MAX;
}

// The run-join gate (LEO-153). Given a candidate run of consecutive short
// lines, return the part of it that may be joined, or the reason it may not.
// See the four conditions in the module header; the shape that forced them is
// Puppeteer's innerText, where an unstripped header menu is one block of short
// lines and one accidental "Sunday Services" used to carry the whole menu in.
//
// A rejected run is NOT consumed: toParagraphs emits its first line and
// re-derives the run from the next one, which is byte-for-byte what
// `text.split(/\n+/)` produced before LEO-143.
function joinableRun(run) {
  if (run.length < MIN_RUN) return { reason: 'too-short' };
  // 1. Leading chrome is never swallowed.
  if (!isScheduleLine(run[0])) return { reason: 'no-leading-signal' };
  // 2. Trailing chrome is left outside the join.
  let last = run.length - 1;
  while (last >= 0 && !isScheduleLine(run[last])) last -= 1;
  const trimmed = run.slice(0, last + 1);
  if (trimmed.length < MIN_RUN) return { reason: 'trimmed-too-short' };
  // 3. A weekday or month word alone — nav wording — never opens a join.
  if (!trimmed.some(isStrongScheduleLine)) return { reason: 'no-strong-signal' };
  // 4. Only ONE line at a time may ride along without a signal of its own.
  //    A schedule's label lines arrive one at a time between its times
  //    ("7:00 Dinner / Dining Hall / 8:15 SESSION #1"); menu items arrive in
  //    blocks, so a gap of two or more lines is chrome and the run is not
  //    joined. This is what stops a header menu that sits directly above a
  //    service-times block — the innerText shape, with no blank line between
  //    them — from being carried in on the schedule's back. It also bounds a
  //    join's density: first and last lines carry a signal and no gap is wider
  //    than one, so at least half of a joined run is signal-carrying.
  let gap = 0;
  for (const line of trimmed) {
    gap = isScheduleLine(line) ? 0 : gap + 1;
    if (gap > MAX_CHROME_GAP) return { reason: 'chrome-gap' };
  }
  return { run: trimmed };
}

// Split a page's extracted text into paragraphs, joining short schedule runs.
//
// Drop-in replacement for `text.split(/\n+/).map(p => p.trim()).filter(Boolean)`:
// identical output for every block that has no joinable run, which is why it is
// safe at all four paragraph call sites. `source` is the page url (or another
// label) and only changes which debug tier reports the join.
function toParagraphs(text, source = null) {
  const out = [];
  const joined = [];
  const rejected = [];

  for (const block of String(text ?? '').split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);

    let i = 0;
    while (i < lines.length) {
      // Longest run of consecutive short lines starting at i, capped so the
      // joined paragraph stays under MAX_JOIN_LEN.
      let end = i;
      let len = 0;
      while (end < lines.length && isShort(lines[end])) {
        const next = len === 0 ? lines[end].length : len + 1 + lines[end].length;
        if (end > i && next > MAX_JOIN_LEN) break;
        len = next;
        end += 1;
      }

      const run = lines.slice(i, end);
      const verdict = joinableRun(run);
      if (verdict.run) {
        out.push(verdict.run.join('\n'));
        joined.push(verdict.run);
        i += verdict.run.length;
      } else {
        // No joinable run here — emit this line exactly as the old split did.
        // Near-misses (the run held a signal somewhere but failed the gate) are
        // the ones worth naming at the verbose tier; a signal-free menu is the
        // ordinary case on every page and would drown the log.
        if (rejected.length < MAX_REJECTED_LOGGED && run.length >= MIN_RUN && run.some(isScheduleLine)) {
          rejected.push({ reason: verdict.reason, run });
        }
        out.push(lines[i]);
        i += 1;
      }
    }
  }

  const where = source ? ` source: ${source}` : ' source: unlabelled call site';

  if (joined.length > 0) {
    const gated = rejected.length > 0 ? `, ${rejected.length} run(s) held back by the chrome gate` : '';
    debug(source ? 'light' : 'normal',
      `joined ${joined.length} short-line run(s), ${joined.reduce((n, r) => n + r.length, 0)} lines${gated} —${where} — first "${joined[0][0]}"`);
    for (const run of joined) debug('verbose', `  run: ${JSON.stringify(run.join(' | '))}`);
  }

  // Why a run that LOOKED like a schedule was not joined (LEO-153) — the
  // question a "my service times are still scattered" report asks. Verbose
  // only: a page's nav trips this on every page of a JS-rendered site.
  for (const { reason, run } of rejected) {
    debug('verbose', `  held back (${reason}) —${where} — ${JSON.stringify(run.join(' | '))}`);
  }

  return out;
}

module.exports = {
  toParagraphs,
  isScheduleLine,
  isStrongScheduleLine,
  SHORT_LINE_MAX,
  MIN_RUN,
  MAX_JOIN_LEN,
};
