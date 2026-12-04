// LEO-142 — page dates, one test per date source, plus the retrieval demotion.
//
// Pure: cheerio over fixture HTML, an injected sitemap fetcher, no DB and no network.
const { test } = require('node:test');
const assert = require('node:assert');
const cheerio = require('cheerio');

const {
  parseDate,
  headerLine,
  pageDate,
  fromUrlPath,
  parseSitemap,
  fetchSitemapUrls,
  createDateTracker,
  demoteStaleEvents,
} = require('../src/services/contentDate');
const { chunkText } = require('../src/services/scraper');

// Fixed clock so a passing test today still passes in 2030.
const NOW = Date.UTC(2026, 10, 14, 12, 0, 0); // 2026-11-14, the date of the scrape audit
const iso = (d) => new Date(d).toISOString().slice(0, 10);

// ── parseDate ───────────────────────────────────────────────────────────────
test('parseDate reads the shapes pages actually declare', () => {
  assert.strictEqual(iso(parseDate('2026-04-05', NOW)), '2026-04-05');
  assert.strictEqual(iso(parseDate('2026-04-05T19:00:00', NOW)), '2026-04-05');
  assert.strictEqual(iso(parseDate('2026-04-05T19:00:00-04:00', NOW)), '2026-04-05');
  assert.strictEqual(iso(parseDate('2026-04', NOW)), '2026-04-01');
  assert.strictEqual(iso(parseDate('2026', NOW)), '2026-01-01');
});

test('a date-only value does not slide a day with the server timezone', () => {
  // Anchored at UTC midnight, so the stored day is the day the page wrote.
  const d = parseDate('2026-04-05', NOW);
  assert.strictEqual(d.getUTCDate(), 5);
  assert.strictEqual(d.getUTCHours(), 0);
});

test('parseDate refuses free text rather than handing it to new Date()', () => {
  for (const bad of ['', null, undefined, 'Sunday Service', 'next week', 'April 5', '05/04/2026']) {
    assert.strictEqual(parseDate(bad, NOW), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('parseDate rejects years outside the plausible window', () => {
  assert.strictEqual(parseDate('0001-01-01', NOW), null);
  assert.strictEqual(parseDate('1970-01-01', NOW), null);
  assert.strictEqual(parseDate('2099-01-01', NOW), null);
  assert.ok(parseDate('2030-01-01', NOW), 'next decade is still plausible for camp dates');
});

test('headerLine is the line that goes in every chunk header', () => {
  assert.strictEqual(headerLine(new Date(Date.UTC(2026, 3, 5))), 'Page date: 2026-04-05');
  assert.strictEqual(headerLine(null), null);
  assert.strictEqual(headerLine(new Date('nope')), null);
});

// ── source 1: JSON-LD ───────────────────────────────────────────────────────
const JSONLD_EVENT = `<!doctype html><html><head>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Event","name":"Holy Week Service",
 "startDate":"2026-04-02T19:00:00-04:00","endDate":"2026-04-05T12:00:00-04:00"}
</script></head><body><h1>Holy Week</h1></body></html>`;

test('JSON-LD Event — endDate wins, and the page is marked an event', () => {
  const got = pageDate(cheerio.load(JSONLD_EVENT), 'https://gbclancaster.org/holy-week', null, NOW);
  assert.strictEqual(iso(got.date), '2026-04-05');
  assert.strictEqual(got.isEvent, true);
  assert.strictEqual(got.source, 'jsonld-event');
  assert.strictEqual(got.header, 'Page date: 2026-04-05');
});

test('JSON-LD Event subtypes need no list entry', () => {
  const html = `<script type="application/ld+json">{"@type":"ChildrensEvent","startDate":"2026-07-13"}</script><body>x</body>`;
  const got = pageDate(cheerio.load(html), 'https://x.test/vbs', null, NOW);
  assert.strictEqual(got.isEvent, true);
  assert.strictEqual(iso(got.date), '2026-07-13');
});

test('JSON-LD @graph is walked, and an Article is not an event', () => {
  const html = `<script type="application/ld+json">
  {"@context":"https://schema.org","@graph":[
    {"@type":"WebSite","name":"GBC"},
    {"@type":"BlogPosting","datePublished":"2026-03-01","dateModified":"2026-03-09"}]}
  </script><body>x</body>`;
  const got = pageDate(cheerio.load(html), 'https://x.test/news/post', null, NOW);
  assert.strictEqual(iso(got.date), '2026-03-01', 'datePublished before dateModified');
  assert.strictEqual(got.isEvent, false);
  assert.strictEqual(got.source, 'jsonld-article');
});

test('an Event beats an Article on the same page', () => {
  const html = `<script type="application/ld+json">{"@type":"Article","datePublished":"2026-01-01"}</script>
  <script type="application/ld+json">{"@type":"Event","startDate":"2026-04-02"}</script><body>x</body>`;
  const got = pageDate(cheerio.load(html), 'https://x.test/p', null, NOW);
  assert.strictEqual(got.isEvent, true);
  assert.strictEqual(iso(got.date), '2026-04-02');
});

test('malformed JSON-LD is skipped, not thrown', () => {
  const html = `<script type="application/ld+json">{ not json </script><body>x</body>`;
  assert.strictEqual(pageDate(cheerio.load(html), 'https://x.test/p', null, NOW), null);
});

// ── source 2: <time datetime> ───────────────────────────────────────────────
test('<time datetime> supplies a date, and an event-ish one is marked an event', () => {
  const plain = `<body><time datetime="2026-02-20">Feb 20</time></body>`;
  const got = pageDate(cheerio.load(plain), 'https://x.test/p', null, NOW);
  assert.strictEqual(iso(got.date), '2026-02-20');
  assert.strictEqual(got.isEvent, false);
  assert.strictEqual(got.source, 'time');

  const ev = `<body><time class="event-date" datetime="2026-02-20">Feb 20</time></body>`;
  assert.strictEqual(pageDate(cheerio.load(ev), 'https://x.test/p', null, NOW).isEvent, true);

  const ip = `<body><time itemprop="startDate" datetime="2026-02-20T10:00">Feb 20</time></body>`;
  const gotIp = pageDate(cheerio.load(ip), 'https://x.test/p', null, NOW);
  assert.strictEqual(gotIp.isEvent, true);
  assert.strictEqual(gotIp.source, 'time-event');
});

test('an event <time> wins over a plain publication <time> on the same page', () => {
  const html = `<body><time datetime="2026-01-02">published</time>
    <time itemprop="startDate" datetime="2026-04-02">starts</time></body>`;
  const got = pageDate(cheerio.load(html), 'https://x.test/p', null, NOW);
  assert.strictEqual(iso(got.date), '2026-04-02');
  assert.strictEqual(got.isEvent, true);
});

// ── source 3: /YYYY/MM/ in the URL ──────────────────────────────────────────
test('/YYYY/MM/ in the path is a date', () => {
  assert.strictEqual(iso(fromUrlPath('https://x.test/2026/03/sermon-notes', NOW).date), '2026-03-01');
  assert.strictEqual(iso(fromUrlPath('https://x.test/blog/2026/03/09/title/', NOW).date), '2026-03-09');
  assert.strictEqual(fromUrlPath('https://x.test/about', NOW), null);
  assert.strictEqual(fromUrlPath('https://x.test/suite/1234/56', NOW), null, 'not a plausible year');
  assert.strictEqual(fromUrlPath('not a url', NOW), null);
});

// ── source 4: sitemap lastmod, and precedence ───────────────────────────────
test('sitemap lastmod is the fallback, and every on-page source outranks it', () => {
  const lastmod = new Date(Date.UTC(2026, 9, 1));
  const bare = pageDate(cheerio.load('<body>x</body>'), 'https://x.test/about', lastmod, NOW);
  assert.strictEqual(iso(bare.date), '2026-10-01');
  assert.strictEqual(bare.source, 'sitemap-lastmod');
  assert.strictEqual(bare.isEvent, false);

  const urlWins = pageDate(cheerio.load('<body>x</body>'), 'https://x.test/2026/03/p', lastmod, NOW);
  assert.strictEqual(urlWins.source, 'url-path');

  const timeWins = pageDate(cheerio.load('<body><time datetime="2026-02-20">x</time></body>'), 'https://x.test/2026/03/p', lastmod, NOW);
  assert.strictEqual(timeWins.source, 'time');

  const ldWins = pageDate(cheerio.load(JSONLD_EVENT), 'https://x.test/2026/03/p', lastmod, NOW);
  assert.strictEqual(ldWins.source, 'jsonld-event');
});

test('a page that declares nothing anywhere has no date', () => {
  assert.strictEqual(pageDate(cheerio.load('<body><p>Sunday worship at 10</p></body>'), 'https://x.test/about', null, NOW), null);
});

// ── sitemap parsing and fetching ────────────────────────────────────────────
test('parseSitemap reads locs, lastmods and CDATA', () => {
  const xml = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://x.test/a</loc><lastmod>2026-10-01</lastmod></url>
    <url><loc><![CDATA[https://x.test/b]]></loc></url>
    <url><lastmod>2026-10-02</lastmod></url>
  </urlset>`;
  const { urls, children } = parseSitemap(xml);
  assert.deepStrictEqual(urls, [
    { loc: 'https://x.test/a', lastmod: '2026-10-01' },
    { loc: 'https://x.test/b', lastmod: null },
  ]);
  assert.deepStrictEqual(children, [], 'a urlset has no children');
});

test('parseSitemap follows a sitemapindex', () => {
  const xml = `<sitemapindex><sitemap><loc>https://x.test/sm-posts.xml</loc></sitemap>
    <sitemap><loc>https://x.test/sm-pages.xml</loc></sitemap></sitemapindex>`;
  const { urls, children } = parseSitemap(xml);
  assert.deepStrictEqual(urls, []);
  assert.deepStrictEqual(children, ['https://x.test/sm-posts.xml', 'https://x.test/sm-pages.xml']);
});

test('fetchSitemapUrls walks one level of index and never throws', async () => {
  const served = {
    'https://x.test/sitemap.xml': '<sitemapindex><sitemap><loc>https://x.test/sm-1.xml</loc></sitemap></sitemapindex>',
    'https://x.test/sm-1.xml': '<urlset><url><loc>https://x.test/events/easter</loc><lastmod>2026-02-01</lastmod></url></urlset>',
  };
  const get = async (u) => {
    if (!(u in served)) throw new Error('404');
    return served[u];
  };
  const urls = await fetchSitemapUrls('https://x.test/', { get });
  assert.deepStrictEqual(urls, [{ loc: 'https://x.test/events/easter', lastmod: '2026-02-01' }]);

  const none = await fetchSitemapUrls('https://x.test/', { get: async () => { throw new Error('ETIMEDOUT'); } });
  assert.deepStrictEqual(none, [], 'a site with no sitemap is not an error');
  assert.deepStrictEqual(await fetchSitemapUrls('not a url', { get }), []);
});

// ── the per-scrape tracker ──────────────────────────────────────────────────
test('createDateTracker seeds the crawl queue from the sitemap and holds the lastmods', async () => {
  const get = async (u) => {
    if (u !== 'https://x.test/sitemap.xml') throw new Error('404');
    return `<urlset>
      <url><loc>https://x.test/</loc><lastmod>2026-10-01</lastmod></url>
      <url><loc>https://x.test/calendar</loc><lastmod>2026-10-02</lastmod></url>
      <url><loc>https://x.test/logo.png</loc></url>
      <url><loc>https://x.test/cart</loc></url>
    </urlset>`;
  };
  const queue = ['https://x.test/'];
  const dates = await createDateTracker({ baseUrl: 'https://x.test/', seed: queue, get, now: NOW });

  assert.ok(queue.includes('https://x.test/calendar'), 'a sitemap-only page reaches the crawl');
  assert.ok(!queue.includes('https://x.test/logo.png'), 'assets are dropped by crawlableUrl');
  assert.strictEqual(queue.filter((u) => u === 'https://x.test/').length, 1, 'the base URL is not queued twice');

  // lastmod is used only when the page itself declares nothing.
  const found = dates.note(cheerio.load('<body>Calendar</body>'), 'https://x.test/calendar');
  assert.strictEqual(iso(found.date), '2026-10-02');
  assert.strictEqual(dates.for('https://x.test/calendar').source, 'sitemap-lastmod');
  assert.strictEqual(dates.for('https://x.test/never-fetched'), null);
});

test('createDateTracker survives a site with no sitemap at all', async () => {
  const queue = ['https://x.test/'];
  const dates = await createDateTracker({
    baseUrl: 'https://x.test/', seed: queue, now: NOW,
    get: async () => { throw new Error('ENOTFOUND'); },
  });
  assert.deepStrictEqual(queue, ['https://x.test/'], 'link crawling is untouched');
  assert.strictEqual(dates.sitemapEntries, 0);
  const found = dates.note(cheerio.load(JSONLD_EVENT), 'https://x.test/holy-week');
  assert.strictEqual(found.isEvent, true, 'on-page extraction still works');
});

// ── the chunk header ────────────────────────────────────────────────────────
test('a known date becomes a Page date line in EVERY chunk header on the page', async () => {
  const dates = await createDateTracker({
    baseUrl: 'https://gbclancaster.org/', now: NOW,
    get: async () => { throw new Error('404'); },
  });
  const url = 'https://gbclancaster.org/holy-week';
  dates.note(cheerio.load(JSONLD_EVENT), url);

  const text = [
    '[H1] Holy Week',
    `[H2] Maundy Thursday\n${'Supper and service in the fellowship hall. '.repeat(20)}`,
    `[H2] Good Friday\n${'A service of readings and darkness at seven in the evening. '.repeat(20)}`,
  ].join('\n\n');

  const chunks = chunkText(text, url, { dates });
  assert.ok(chunks.length >= 2, `expected a split page, got ${chunks.length}`);
  for (const c of chunks) {
    const header = c.content.split('\n\n')[0];
    assert.ok(header.includes('Page date: 2026-04-05'), `header missing the date: ${header}`);
    assert.strictEqual(iso(c.contentDate), '2026-04-05');
    assert.strictEqual(c.contentIsEvent, true);
  }
});

test('an undated page chunks exactly as it did before', () => {
  const text = '[H1] About\n\nWe are a church in Lancaster. ' + 'More about us. '.repeat(40);
  const withTracker = chunkText(text, 'https://x.test/about', {});
  assert.ok(!withTracker[0].content.includes('Page date:'));
  assert.strictEqual(withTracker[0].contentDate, null);
  assert.strictEqual(withTracker[0].contentIsEvent, false);
});

// ── the retrieval demotion ──────────────────────────────────────────────────
const chunk = (url, over = {}) => ({ url, content: url, score: 0.8, ...over });
const past = new Date(Date.UTC(2026, 3, 5));    // April, before NOW
const future = new Date(Date.UTC(2026, 11, 24)); // December, after NOW
const today = new Date(NOW);

test('a finished event goes to the back and is NOT dropped', () => {
  const input = [
    chunk('/holy-week', { contentDate: past, contentIsEvent: true, score: 0.81 }),
    chunk('/service-times', { score: 0.76 }),
  ];
  const out = demoteStaleEvents(input, NOW);
  assert.strictEqual(out.length, 2, 'demote, never drop');
  assert.deepStrictEqual(out.map((c) => c.url), ['/service-times', '/holy-week']);
});

test('demotion is stable on both sides, so score order survives within each', () => {
  const input = [
    chunk('/past-a', { contentDate: past, contentIsEvent: true }),
    chunk('/now-a'),
    chunk('/past-b', { contentDate: new Date(Date.UTC(2026, 1, 1)), contentIsEvent: true }),
    chunk('/now-b'),
  ];
  assert.deepStrictEqual(
    demoteStaleEvents(input, NOW).map((c) => c.url),
    ['/now-a', '/now-b', '/past-a', '/past-b'],
  );
});

test('an event today or still to come is not demoted', () => {
  for (const d of [today, future]) {
    const input = [chunk('/event', { contentDate: d, contentIsEvent: true }), chunk('/other')];
    assert.deepStrictEqual(demoteStaleEvents(input, NOW).map((c) => c.url), ['/event', '/other']);
  }
});

test('an old ARTICLE keeps its place — only events fade', () => {
  const input = [chunk('/news/2019-history', { contentDate: past, contentIsEvent: false }), chunk('/other')];
  assert.deepStrictEqual(demoteStaleEvents(input, NOW).map((c) => c.url), ['/news/2019-history', '/other']);
});

test('undated chunks and odd input are left exactly as they came', () => {
  const input = [chunk('/a'), chunk('/b', { contentDate: null, contentIsEvent: true }), chunk('/c', { contentDate: 'nope', contentIsEvent: true })];
  assert.deepStrictEqual(demoteStaleEvents(input, NOW).map((c) => c.url), ['/a', '/b', '/c']);
  assert.deepStrictEqual(demoteStaleEvents([], NOW), []);
  assert.deepStrictEqual(demoteStaleEvents(null, NOW), []);
  const one = [chunk('/solo', { contentDate: past, contentIsEvent: true })];
  assert.deepStrictEqual(demoteStaleEvents(one, NOW), one, 'the only answer a site has is still the answer');
});

test('a stored contentDate string (as mongo lean() returns it) still demotes', () => {
  const input = [chunk('/past', { contentDate: past.toISOString(), contentIsEvent: true }), chunk('/now')];
  assert.deepStrictEqual(demoteStaleEvents(input, NOW).map((c) => c.url), ['/now', '/past']);
});

test('queue seeding is capped so a huge sitemap cannot starve link discovery', async () => {
  const { MAX_SITEMAP_SEED } = require('../src/services/contentDate');
  const many = Array.from({ length: MAX_SITEMAP_SEED + 50 }, (_, i) =>
    `<url><loc>https://x.test/p${i}</loc><lastmod>2026-10-01</lastmod></url>`).join('');
  const get = async (u) => {
    if (u !== 'https://x.test/sitemap.xml') throw new Error('404');
    return `<urlset>${many}</urlset>`;
  };
  const queue = ['https://x.test/'];
  const dates = await createDateTracker({ baseUrl: 'https://x.test/', seed: queue, get, now: NOW });
  assert.strictEqual(dates.seeded, MAX_SITEMAP_SEED);
  assert.strictEqual(queue.length, MAX_SITEMAP_SEED + 1);
  // Every entry still contributes its lastmod, whether or not it was seeded.
  const beyond = dates.note(cheerio.load('<body>x</body>'), `https://x.test/p${MAX_SITEMAP_SEED + 10}`);
  assert.strictEqual(iso(beyond.date), '2026-10-01');
});
