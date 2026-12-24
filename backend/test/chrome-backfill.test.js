// Site-wide chrome reaches the chunks of pages the site never changes (LEO-169).
//
// The gap this closes: stripping happens where keepPara runs, i.e. only for a
// page the crawl re-chunks, and a smart rescrape re-chunks only the pages whose
// raw text hashed differently. The strip set is cached on the Entity and used
// from the NEXT crawl on — by which time every page carrying the chrome hashes
// exactly as it did before and is skipped. The reCAPTCHA notice measured in 139
// harvestlanefarmmarket.com chunks therefore survived every LeoRefresh; only a
// superadmin force scrape ever cleared it.
//
// Driven against the real rescrapeSite over a local fixture server, three crawls
// deep, because that is the only way to show the thing the item is about:
//
//   crawl 1  nothing known, nothing stripped — the corpus the item describes,
//            chrome in every page's chunks, every stamp ''
//   crawl 2  the set is now known and NO page's content changed. This is the
//            crawl that used to do nothing at all.
//   crawl 3  same set, same content, stamps current — and nothing is re-embedded,
//            so the backfill converges instead of churning the corpus nightly.
//
// Voyage, Claude, Puppeteer and robots.txt are stubbed through require.cache;
// 127.0.0.1 is the only I/O. Every fixture page is server-rendered with an H1,
// so Pass 2 is never needed. No page path matches HIGH_PRIORITY_PATTERNS — a
// priority page is re-embedded on every crawl regardless, which would mask the
// convergence check.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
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

stubModule(require.resolve(path.join(srcDir, 'services', 'embeddings.js')), {
  embedTexts: async (texts) => texts.map(() => [0.1, 0.2]),
  embedQuery: async () => [0.1, 0.2],
});
stubModule(require.resolve(path.join(srcDir, 'services', 'claude.js')), {
  analyzePageStructure: async () => ({ exclude: [], include: [] }),
});
stubModule(require.resolve(path.join(srcDir, 'services', 'puppeteerNav.js')), {
  launchBrowser: async () => ({ close: async () => {} }),
  acquirePage: async () => { throw new Error('Puppeteer is not available in this suite'); },
  releasePage: () => {},
  navigate: async () => {},
  noteFallback: () => {},
  puppeteerSummary: () => null,
});
stubModule(require.resolve(path.join(srcDir, 'services', 'robots.js')), {
  LEO_USER_AGENT: 'LeoAI-test/1.0',
  shouldSkipUrl: async () => false,
  summariseRobots: () => {},
});

const { rescrapeSite } = require('../src/services/scraper');
const { fingerprint, chromeStamp, createChromeTracker, chromeUpdate } = require('../src/services/boilerplate');

// --- fixture site -----------------------------------------------------------

// Over BOILERPLATE_MAX (200) so cross-page paragraph dedup never touches it:
// stripping this is the site-wide pass's job, and the item's measured case is
// exactly a block long enough to bypass dedup.
const CHROME = 'This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply. '
  + 'Copyright 2026 Fixture Chapel, all rights reserved. Site built and maintained by somebody else entirely, '
  + 'who would like you to know about it in the footer of every single page of the site.';

const BODY = (name) => `This is the body copy that belongs to the ${name} page and nowhere else on the fixture `
  + `site. It runs well past THIN_PAGE_THRESHOLD on its own, with the chrome stripped, so the ${name} page is `
  + 'chunked as a normal page rather than folded into a multi-URL group chunk. Padding follows: '
  + `${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name}.`;

// Chrome on five of the six pages. /quiet carries none, and must never be
// re-chunked on the strength of a strip that does not apply to it.
const CHROMED = ['about', 'give', 'visit', 'what-we-believe'];
const CLEAN = 'quiet';

function pageHtml(title, paragraphs, links = []) {
  return `<!doctype html><html><head><title>${title}</title></head><body>`
    + `<h1>${title}</h1>`
    + paragraphs.map((p) => `<p>${p}</p>`).join('')
    + links.map((href) => `<a href="${href}">${href}</a>`).join('')
    + '</body></html>';
}

const ROUTES = {
  '/': pageHtml('Fixture Chapel', [BODY('home'), CHROME], [...CHROMED.map((s) => `/${s}`), `/${CLEAN}`]),
};
for (const s of CHROMED) ROUTES[`/${s}`] = pageHtml(`Spoke ${s}`, [BODY(s), CHROME], ['/']);
ROUTES[`/${CLEAN}`] = pageHtml(`Spoke ${CLEAN}`, [BODY(CLEAN)], ['/']);

// A three-page corner of the same host that links only within itself, so a crawl
// started at /tiny/ ends after three pages — under MIN_SITE_PAGES. That is the
// LEO-178 case as the crawler actually produces it: a small site, a crawl where
// honorRobots disallowed most paths, a night where fetches failed, or a rescrape
// that stopped early. It carries the same chrome, so the held set has something
// to strip and the assertions can tell holding from pausing.
// No trailing slash on the hub: canonicalUrl() normalises one away, and the
// fixture server answers only the paths it is given.
const TINY = ['/tiny', '/tiny/a', '/tiny/b'];
for (const p of TINY) ROUTES[p] = pageHtml(`Tiny ${p}`, [BODY(p.slice(1).split('/').join('-')), CHROME], TINY);

const KNOWN = { fingerprints: [fingerprint(CHROME)] };

let server;
let baseUrl;
// The three crawls, and the ScrapedPage rows each one leaves behind.
let first;
let second;
let third;
// A fourth crawl, of the three-page corner, with the same set cached (LEO-178).
let tiny;

/** The ScrapedPage rows persistRescrapeResult would hold after a crawl. */
function rowsAfter(previous, result) {
  const rows = new Map(previous.map((r) => [r.url, { ...r }]));
  for (const p of result.pageHashUpdates) {
    const row = rows.get(p.url) || { url: p.url };
    rows.set(p.url, { ...row, contentHash: p.hash, chromeStamp: p.chromeStamp });
  }
  return [...rows.values()];
}

/** Everything a crawl filed under a real page URL — not the synthetic site-wide one. */
function pageChunks(result) {
  return [...result.embeddedChunks, ...result.thinGroupChunks];
}

test.before(async () => {
  server = http.createServer((req, res) => {
    const body = ROUTES[new URL(req.url, 'http://x').pathname];
    if (!body) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html><body>not found</body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Crawl 1 — a first-ever crawl: no stored pages, nothing known, nothing stripped.
  first = await rescrapeSite(baseUrl, [], { crawlSettings: {}, siteChrome: null });
  const rows1 = rowsAfter([], first);

  // Crawl 2 — the set the first crawl detected is now cached, and not one page's
  // content changed. Without LEO-169 this crawl re-embeds nothing.
  second = await rescrapeSite(baseUrl, rows1, { crawlSettings: {}, siteChrome: KNOWN });
  const rows2 = rowsAfter(rows1, second);

  // Crawl 3 — same set, same content, stamps now current.
  third = await rescrapeSite(baseUrl, rows2, { crawlSettings: {}, siteChrome: KNOWN });

  // Crawl 4 — the same cached set, but only three pages reachable (LEO-178).
  tiny = await rescrapeSite(`${baseUrl}${TINY[0]}`, [], { crawlSettings: {}, siteChrome: KNOWN });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

// --- the corpus the item describes -----------------------------------------

test('crawl 1 stores the chrome in every page it is on, and stamps nothing', () => {
  const chromed = pageChunks(first).filter((c) => c.content.includes('protected by reCAPTCHA'));
  assert.ok(chromed.length >= CHROMED.length,
    `the first crawl strips nothing, so the chrome must reach the corpus: got ${chromed.length} chunk(s)`);
  for (const p of first.pageHashUpdates) {
    assert.equal(p.chromeStamp, '', `${p.url}: nothing was known, so nothing can be stamped`);
  }
});

// --- the fix ----------------------------------------------------------------

test('crawl 2 re-chunks the chrome pages although their content hash is unchanged', () => {
  const expected = [`${baseUrl}/`, ...CHROMED.map((s) => `${baseUrl}/${s}`)].sort();
  const changed = [...second.changedUrls].sort();
  assert.deepEqual(changed, expected,
    'every page carrying the chrome must be re-chunked; its raw text hashes exactly as before');
  for (const p of second.pageHashUpdates) {
    assert.equal(p.contentChanged, false, `${p.url}: the fixture served identical bytes`);
  }
});

test('crawl 2 leaves no chrome in any page chunk', () => {
  const leaked = pageChunks(second)
    .filter((c) => c.content.includes('protected by reCAPTCHA'))
    .map((c) => c.url);
  assert.deepEqual(leaked, [], 'the stored chunks of an unchanged page are what the item says never get cleaned');
  assert.ok(pageChunks(second).length > 0, 'and the pages must still be chunked, not emptied');
});

test('crawl 2 keeps one copy of the chrome, in the site-wide chunk', () => {
  const kept = (second.siteWideChunks || []).filter((c) => c.content.includes('protected by reCAPTCHA'));
  assert.equal(kept.length, 1, 'LEO-141 — a stripped block is never destroyed');
});

test('crawl 2 does not touch a page the strip does not apply to', () => {
  const quiet = `${baseUrl}/${CLEAN}`;
  assert.ok(!second.changedUrls.includes(quiet),
    'a page carrying no chrome has no stamp to move, so re-embedding it would be pure cost');
  assert.ok(second.unchangedUrls.includes(quiet), 'it is reported unchanged, as it was');
});

test('crawl 2 records the stamp its chunks were built against', () => {
  const stamped = second.pageHashUpdates.map((p) => p.url).sort();
  assert.deepEqual(stamped, [`${baseUrl}/`, ...CHROMED.map((s) => `${baseUrl}/${s}`)].sort(),
    'a page row is only rewritten when that page was re-chunked');
  for (const p of second.pageHashUpdates) {
    assert.notEqual(p.chromeStamp, '', `${p.url}: the row must record what was stripped from it`);
  }
  const quiet = second.pageHashUpdates.find((p) => p.url === `${baseUrl}/${CLEAN}`);
  assert.equal(quiet, undefined, 'the chrome-free page is not in pageHashUpdates at all');
});

// --- and it converges -------------------------------------------------------

test('crawl 3 re-embeds nothing — the backfill happens once, not nightly', () => {
  assert.equal(third.unchangedUrls.length, CHROMED.length + 2,
    'the whole fixture site must have been crawled — an empty crawl would pass the rest for free');
  assert.deepEqual(third.changedUrls, [],
    'with every stamp current and no content change there is nothing to re-chunk');
  assert.equal(third.embeddedChunks.length, 0, 'so no page chunk is rewritten');
  assert.equal(third.thinGroupUrls.length, 0, 'and no thin group is rebuilt');
});

// --- a crawl too short to form a verdict (LEO-178) ---------------------------

test('a crawl under the page floor reports no verdict, and holds the cached set', () => {
  assert.equal(tiny.siteChrome.pageCount, TINY.length,
    'the three-page corner must be the whole crawl, or the floor is not what is being tested');
  assert.equal(tiny.siteChrome.learned, false, 'under MIN_SITE_PAGES the pass never engaged');
  assert.equal(tiny.siteChrome.fingerprints, null, 'so it has no fingerprints to offer, empty or otherwise');

  const set = chromeUpdate({ siteChrome: tiny.siteChrome });
  assert.ok(!('siteChrome.fingerprints' in set),
    'the Entity write must leave the learned set alone — wiping it embeds the chrome a second time');
  assert.equal(set['siteChrome.pageCount'], TINY.length, 'while still recording what this crawl read');
});

test('the held set is still doing its job during that crawl', () => {
  // Holding is not pausing. The crawl strips with the cached set as usual, so the
  // corpus does not gain a second copy of the chrome on the way through.
  const leaked = pageChunks(tiny).filter((c) => c.content.includes('protected by reCAPTCHA'));
  assert.deepEqual(leaked.map((c) => c.url), [], 'the cached set is what keepPara strips with');
  assert.ok(pageChunks(tiny).length > 0, 'and the three pages are still chunked');
  assert.deepEqual(tiny.siteWideChunks || [], [],
    "no verdict means no 'Site-wide info' chunk either — scrapePersist leaves the stored copy standing");
});

// --- chromeStamp itself -----------------------------------------------------

test('chromeStamp is empty when this crawl strips nothing from this page', () => {
  assert.equal(chromeStamp(`[H1] Title\n\n${CHROME}`, new Set()), '', 'no known set');
  assert.equal(chromeStamp(`[H1] Title\n\n${BODY('x')}`, new Set(KNOWN.fingerprints)), '',
    'known set, but none of it is on this page');
  assert.equal(chromeStamp('', new Set(KNOWN.fingerprints)), '', 'no text at all');
});

test('chromeStamp moves when the set that applies to the page moves', () => {
  const other = fingerprint('Some other block entirely, repeated across the whole of a different site.');
  const one = chromeStamp(`[H1] Title\n\n${CHROME}`, new Set(KNOWN.fingerprints));
  assert.notEqual(one, '', 'the block is on the page and in the set');
  // A set that gained a fingerprint this page does not carry is not this page's
  // problem — the stamp is over what is actually stripped HERE.
  assert.equal(chromeStamp(`[H1] Title\n\n${CHROME}`, new Set([...KNOWN.fingerprints, other])), one);
  // Losing the block from the set moves the stamp back, so the page is re-chunked
  // and gets its paragraph returned to it.
  assert.equal(chromeStamp(`[H1] Title\n\n${CHROME}`, new Set([other])), '');
});

test('chromeStamp ignores the order the fingerprints were found in', () => {
  const a = 'A footer block that repeats on every single page of the site and is well past the dedup ceiling.';
  const b = 'A second footer block, also on every page, also past the ceiling, also chrome by any reading of it.';
  const known = new Set([fingerprint(a), fingerprint(b)]);
  assert.equal(chromeStamp(`${a}\n\n${b}`, known), chromeStamp(`${b}\n\n${a}`, known));
});

test('the tracker reports a stamp move as stale, and an unchanged one as not', () => {
  const chrome = createChromeTracker({ known: KNOWN.fingerprints, baseUrl: 'https://x.test', domain: 'x.test' });
  const page = { url: 'https://x.test/a', text: `[H1] A\n\n${CHROME}` };
  const fresh = chrome.stamp(page, '');
  assert.equal(fresh.stale, true, 'a row with no stamp predates the strip');
  assert.notEqual(fresh.stamp, '');
  assert.deepEqual(chrome.stamp(page, fresh.stamp), { stamp: fresh.stamp, stale: false },
    'and once recorded it is not re-chunked again');
});
