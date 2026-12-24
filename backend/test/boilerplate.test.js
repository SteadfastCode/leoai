// Site-wide boilerplate strip (LEO-141).
//
// Driven against a FIXTURE SITE — ten pages of extracted text in exactly the
// shape fetchPage hands to the chunker ([H1]/[H2] markers, [SB] block markers,
// blank-line-separated paragraphs). The site carries, on every page:
//   - a reCAPTCHA notice (the harvestlanefarmmarket.com case, 139 chunks)
//   - a footer address + service-times block (the gbclancaster.org case — the
//     block that must survive the strip, because it is the only place on the
//     site those times appear)
//   - a Squarespace consent banner (LEO-132's case, which must be stripped and
//     must NOT be promoted into the 'Site-wide info' chunk)
// and, on exactly two pages, one staff member's bio — the per-person-bio
// regression 0a0ab27 fixed, which must not come back.
//
// The fixture FOOTER is deliberately ONE long line, so it exercises the strip
// without tripping buildHoursChunk's 80-char line gate. The LEO-167 tests layer
// a real <br>-separated footer hours block on top of the same site, because that
// is the shape the strip used to swallow whole.
//
// No DB, no network, no browser: the embedding call is injected.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createChromeTracker,
  isBoilerplate,
  buildSiteWideContent,
  siteWideUrlFor,
  cachedStructure,
  chromeUpdate,
  splitSiteWide,
  fingerprint,
  eligible,
  MIN_SITE_PAGES,
  MAX_CHUNKS,
  MAX_CHUNK_LEN,
  PASS1_MAX_AGE_DAYS,
} = require('../src/services/boilerplate');

const { chunkText, buildGroupChunks } = require('../src/services/scraper');
const { buildHoursChunk } = require('../src/services/hoursChunk');

const RECAPTCHA = 'This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.';
const FOOTER = 'Grace Baptist Church · 123 Lititz Pike, Lancaster, PA 17601 · (717) 555-0142 · Sunday worship 9:30 AM and 10:45 AM';
const CONSENT = 'Select “Accept all” to agree to our use of cookies and similar technologies to enhance your browsing experience, security, analytics and customization. Select ”Manage cookies” to make more choices or opt out.';
const NAV = 'Home About Ministries Sermons Events Give Contact';
const BIO = 'Pastor Kelly Robinson has served Grace Baptist since 2011. He studied at Westminster and spends his free time restoring a 1962 tractor with his three sons.';

/** One page of the fixture site, chrome included, in extracted-text shape. */
function page(url, body, extra = []) {
  return {
    url,
    text: [CONSENT, NAV, ...body, ...extra, RECAPTCHA, `[SB]${FOOTER}`].join('\n\n'),
  };
}

function fixtureSite() {
  const topics = [
    ['[H1] Welcome to Grace Baptist', 'We are a church family in Lancaster County that loves to open the Scriptures together every week and to welcome anyone who walks in the door.'],
    ['[H1] About Us', 'Grace Baptist was planted in 1974 by a handful of families meeting in a living room on East King Street, and we have met on the same corner ever since.'],
    ['[H1] Ministries', 'Our childrens ministry, youth group, mens and womens studies and the Tuesday night prayer meeting all run through the school year.'],
    ['[H1] Sermons', 'Every Sunday message is recorded and posted here within a day, going back to the spring of 2008 when we started recording them.'],
    ['[H1] Events', 'The church calendar covers the fall picnic, the Christmas concert, the Good Friday service and the summer day camp for grade schoolers.'],
    ['[H1] Giving', 'Offerings can be dropped in the box at the back of the sanctuary or given online, and the deacons publish a quarterly summary of where it went.'],
    ['[H1] Contact', 'The church office is open Tuesday through Friday and the quickest way to reach anyone is the phone number in the footer of this page.'],
    ['[H1] Beliefs', 'We hold to the Trinity, the authority of Scripture, the bodily resurrection of Christ and salvation by grace through faith alone.'],
  ];
  const pages = topics.map(([h1, body], i) => page(`https://gbc.test/p${i}`, [h1, body]));
  // The bio lives on the staff listing AND on its own detail page — two pages.
  pages.push(page('https://gbc.test/staff', ['[H1] Our Staff', BIO]));
  pages.push(page('https://gbc.test/staff/kelly-robinson', ['[H1] Kelly Robinson', BIO]));
  return pages;
}

/**
 * MIN_SITE_PAGES pages that share no block at all — the site after its chrome
 * was taken off, which is the one crawl whose empty result IS evidence (LEO-178).
 */
function bareSite() {
  return fixtureSite().slice(0, MIN_SITE_PAGES).map((p, i) => ({
    url: p.url,
    text: [`[H1] Page ${i}`, `Body copy that belongs to page ${i} of the fixture site and to no other page of it.`].join('\n\n'),
  }));
}

// The dosiedough.com footer, in the shape LEO-143's toParagraphs emits for a
// <br>-separated block: one paragraph, one short line each.
const HOURS = 'Monday - Saturday\n7 am - 2 pm\nSunday\n8 am - 2 pm';

/** The fixture site with that block appended to every page. */
function hoursSite(block = `[SB]${HOURS}`) {
  return siteWithChrome([block]);
}

/** The fixture site with `blocks` appended as chrome to every page. */
function siteWithChrome(blocks) {
  return fixtureSite().map((p) => ({ url: p.url, text: [p.text, ...blocks].join('\n\n') }));
}

// A unique repeated block of roughly `len` chars with an infoScore of 0 — no
// digits, no day words, no address or price — i.e. the shape the LEO-170
// ranking sorts to the BACK of the preserved copy, which is what used to get it
// stripped from every page and stored nowhere.
function blurb(tag, len) {
  const filler = 'lorem ipsum dolor amet consectetur adipiscing elit sed eiusmod tempor ';
  return `${tag} ${filler.repeat(Math.ceil(len / filler.length))}`.slice(0, len).trim();
}

/** The 'Site-wide info' parts of a chunk set, as one string. */
const infoText = (chunks) => chunks.filter((c) => c.label !== 'Hours').map((c) => c.content).join('\n\n');

test('a block on most pages of the fixture site is detected; a two-page bio is not', () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test', domain: 'gbc.test' });
  chrome.note(fixtureSite());
  const report = chrome.report();

  assert.equal(report.pageCount, 10);
  assert.ok(report.fingerprints.includes(fingerprint(RECAPTCHA)), 'reCAPTCHA notice is site-wide');
  assert.ok(report.fingerprints.includes(fingerprint(FOOTER)), 'footer block is site-wide');
  assert.ok(report.fingerprints.includes(fingerprint(NAV)), 'rendered nav text is site-wide');
  assert.ok(!report.fingerprints.includes(fingerprint(BIO)), 'a bio on 2 of 10 pages is NOT site-wide');
  // The one-per-page body paragraphs are never site-wide.
  assert.ok(!report.fingerprints.includes(fingerprint('[H1] About Us')));
  assert.equal(report.blocks.some((b) => b.includes('planted in 1974')), false);
});

test('headings and consent paragraphs are never eligible', () => {
  assert.equal(eligible('[H1] Our Staff'), false);
  assert.equal(eligible('[H2#hours] Hours'), false);
  assert.equal(eligible('[SB][H3] Deacons'), false);
  assert.equal(eligible(CONSENT), false, 'LEO-132 owns consent text');
  assert.equal(eligible('Menu'), false, 'under the block-length floor');
  assert.equal(eligible(`[SB]${FOOTER}`), true);
});

test('a heading repeated on every page is still never called boilerplate', () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test' });
  chrome.note(fixtureSite().map((p) => ({ url: p.url, text: ['[H1] Grace Baptist Church', p.text].join('\n\n') })));
  assert.ok(!chrome.report().fingerprints.includes(fingerprint('[H1] Grace Baptist Church')));
});

test('the pass does not engage on a site under the page floor', () => {
  const small = fixtureSite().slice(0, MIN_SITE_PAGES - 1);
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test' });
  chrome.note(small);
  const report = chrome.report();
  assert.equal(report.pageCount, MIN_SITE_PAGES - 1, 'what the crawl read is recorded either way');
  // LEO-178 — NO verdict, which is not the same fact as an EMPTY verdict.
  assert.equal(report.learned, false, 'a crawl under the floor learned nothing about the site');
  assert.equal(report.fingerprints, null, 'nothing is stripped on a tiny site');
  assert.equal(report.blocks, null);
});

// --- a short crawl must not wipe the learned set (LEO-178) -------------------

test('a crawl under the page floor holds the stored fingerprints instead of blanking them', () => {
  // The item's case. Four pages read — a small site, a crawl where honorRobots
  // disallowed most paths, a night where fetches failed, a rescrape that stopped
  // early — so detected() is empty for lack of evidence, not because the site
  // stopped repeating anything. Blanking the set here does not merely pause the
  // strip: scrapePersist guards the preserved 'Site-wide info' chunk with
  // `siteWideChunks.length > 0`, so that copy survives while the next crawl, with
  // nothing to strip with, puts the same text back into every page's chunks.
  const chrome = createChromeTracker({ known: [fingerprint(FOOTER)], baseUrl: 'https://gbc.test', domain: 'gbc.test' });
  chrome.note(fixtureSite().slice(0, MIN_SITE_PAGES - 1));
  const set = chromeUpdate({ siteChrome: chrome.report() });

  assert.ok(!('siteChrome.fingerprints' in set), 'the stored set must be left exactly as it was');
  assert.ok(!('siteChrome.blocks' in set), 'and so must the blocks the preserved copy was built from');
  assert.ok(!('siteChrome.at' in set), 'nothing was learned, so nothing was learned at a date');
  assert.equal(set['siteChrome.pageCount'], MIN_SITE_PAGES - 1,
    'the page count this crawl read is still written, or a held cache reads as a confirmed one');
});

test('a crawl that reaches the page floor writes the set it found', () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test', domain: 'gbc.test' });
  chrome.note(fixtureSite().slice(0, MIN_SITE_PAGES));
  const report = chrome.report();
  const set = chromeUpdate({ siteChrome: report });

  assert.equal(report.learned, true, 'the floor was reached, so this crawl has a verdict');
  assert.ok(set['siteChrome.fingerprints'].includes(fingerprint(FOOTER)), 'the footer is site-wide on all five');
  assert.ok(set['siteChrome.blocks'].some((b) => b.includes('Lititz Pike')));
  assert.equal(set['siteChrome.pageCount'], MIN_SITE_PAGES);
  assert.ok(set['siteChrome.at'] instanceof Date);
});

test('a crawl that reaches the floor and finds no chrome DOES clear the stored set', () => {
  // The other half of the distinction: this crawl read enough of the site to
  // say something, and what it says is that nothing repeats any more. A site
  // that redesigned or dropped its footer must not be stuck with the old set.
  const chrome = createChromeTracker({ known: [fingerprint(FOOTER)], baseUrl: 'https://gbc.test', domain: 'gbc.test' });
  chrome.note(bareSite());
  const report = chrome.report();

  assert.equal(report.learned, true);
  assert.deepEqual(report.fingerprints, [], 'an empty verdict, genuinely reached');
  const set = chromeUpdate({ siteChrome: report });
  assert.deepEqual(set['siteChrome.fingerprints'], [], 'so the stored set is replaced in full');
  assert.deepEqual(set['siteChrome.blocks'], []);
  assert.equal(set['siteChrome.pageCount'], MIN_SITE_PAGES);
});

test('the recomputed set drops a block the site stopped repeating', () => {
  const stale = fingerprint('A promo ribbon nobody renders any more on this website');
  const chrome = createChromeTracker({ known: [stale], baseUrl: 'https://gbc.test' });
  chrome.note(fixtureSite());
  assert.ok(chrome.known.has(stale), 'it is still stripped during THIS crawl');
  assert.ok(!chrome.report().fingerprints.includes(stale), 'and gone from the next crawl on');
});

test("the 'Site-wide info' chunk keeps the footer and omits the consent banner", async () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test/', domain: 'gbc.test' });
  chrome.note(fixtureSite());

  const [content, ...extraParts] = buildSiteWideContent(chrome.detected(), 'https://gbc.test/');
  assert.deepEqual(extraParts, [], 'this site\'s chrome fits one chunk');
  assert.match(content, /\[H1\] Site-wide info/);
  assert.ok(!content.includes('part 1 of'), 'and a single part is worded as it always was');
  assert.ok(content.includes(FOOTER), 'the service times and address survive');
  assert.ok(!content.includes('Accept all'), 'the consent banner is not promoted');
  // Info-bearing blocks are ranked first, so they land in part 1.
  assert.ok(content.indexOf(FOOTER) < content.indexOf(NAV));

  let asked = null;
  // One text, because this fixture's footer is a single long line — see LEO-167
  // below for the site whose footer also yields a standalone hours chunk.
  const [chunk, ...rest] = await chrome.siteWideChunks(async (texts) => { asked = texts; return [[0.1, 0.2]]; });
  assert.equal(asked.length, 1, 'one embedding call, one chunk');
  assert.deepEqual(rest, []);
  assert.equal(chunk.url, 'https://gbc.test/#site-wide');
  assert.equal(chunk.url, siteWideUrlFor('https://gbc.test/anything?x=1'));
  assert.equal(chunk.label, 'Site-wide info');
  assert.deepEqual(chunk.embedding, [0.1, 0.2]);
  assert.deepEqual(chunk.sourceUrls, [chunk.url]);
});

test('no detected blocks means no chunk, and a missing embedder means no chunk', async () => {
  const empty = createChromeTracker({ baseUrl: 'https://gbc.test' });
  empty.note(fixtureSite().slice(0, 2));
  assert.deepEqual(await empty.siteWideChunks(async () => [[0]]), []);

  const full = createChromeTracker({ baseUrl: 'https://gbc.test' });
  full.note(fixtureSite());
  assert.deepEqual(await full.siteWideChunks(undefined), []);
  assert.deepEqual(buildSiteWideContent([], 'https://gbc.test'), []);
});

// ---------------------------------------------------------------------------
// LEO-170 — the preserved copy is a cap on how much chrome the strip TAKES,
// never a cap on what survives the crawl.
// ---------------------------------------------------------------------------

// Twelve ~700-char repeated blurbs: far more than MAX_CHUNKS * MAX_CHUNK_LEN,
// every one of them with an infoScore of 0, which is precisely what the old
// single-chunk ranking dropped while still stripping it from every page.
const OVERFLOW = ['alfa', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett', 'kilo', 'lima']
  .map((t) => blurb(t, 700));

test('every block the next crawl strips is in a site-wide chunk (LEO-170)', async () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test/', domain: 'gbc.test' });
  chrome.note(siteWithChrome(OVERFLOW));

  const detected = chrome.detected();
  const { fingerprints, blocks } = chrome.report();
  assert.ok(fingerprints.length > 0, 'the strip still happens');
  assert.ok(fingerprints.length < detected.length, 'and this fixture really does overflow the cap');

  const chunks = await chrome.siteWideChunks(async (texts) => texts.map((_t, i) => [i]));
  const kept = infoText(chunks);
  for (const b of blocks) {
    assert.ok(kept.includes(b), `a stripped block must be preserved: "${b.slice(0, 40)}"`);
  }

  // The converse, which is the actual fix: what is NOT preserved is NOT
  // stripped, so it goes on living in every page it appears on.
  const strip = new Set(fingerprints);
  const overflowed = detected.filter((h) => !strip.has(h.fp));
  assert.ok(overflowed.length > 0);
  for (const h of overflowed) {
    assert.equal(isBoilerplate(h.text, { boilerplate: strip }), false, 'an unpreserved block is never stripped');
    assert.ok(!kept.includes(h.text));
  }
  // The footer's address and service times are info-bearing, so they are never
  // what overflows — they are packed into part 1.
  assert.ok(chunks[0].content.includes(FOOTER));
});

test('the preserved copy spans parts, each inside the per-chunk cap (LEO-170)', async () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test/', domain: 'gbc.test' });
  chrome.note(siteWithChrome([`[SB]${HOURS}`, ...OVERFLOW]));

  const chunks = await chrome.siteWideChunks(async (texts) => texts.map((_t, i) => [i]));
  const parts = chunks.filter((c) => c.label !== 'Hours');
  assert.ok(parts.length > 1 && parts.length <= MAX_CHUNKS, `${parts.length} parts, capped at ${MAX_CHUNKS}`);

  parts.forEach((c, i) => {
    assert.equal(c.label, `Site-wide info (part ${i + 1})`);
    assert.equal(c.pageH1, 'Site-wide info');
    assert.equal(c.chunkIndex, i);
    assert.equal(c.url, siteWideUrlFor('https://gbc.test/'));
    assert.deepEqual(c.sourceUrls, [c.url]);
    assert.deepEqual(c.embedding, [i]);
    assert.match(c.content, new RegExp(`\\(part ${i + 1} of ${parts.length}\\)`));
    // 'stays a chunk, not a page dump' — now true of EVERY chunk, including the
    // first, which the old loop let through at any length.
    assert.ok(c.content.length <= MAX_CHUNK_LEN + 200, `part ${i + 1} is ${c.content.length} chars`);
  });

  // The hours chunk still comes last, and the parts do not displace it.
  const hours = chunks[chunks.length - 1];
  assert.equal(hours.label, 'Hours');
  assert.equal(hours.chunkIndex, parts.length);
  assert.match(hours.content, /Monday - Saturday: 7 am - 2 pm/);
});

test('a repeated block too long for any chunk is left on its pages (LEO-170)', async () => {
  const long = blurb('mission', MAX_CHUNK_LEN + 200);
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test/', domain: 'gbc.test' });
  chrome.note(siteWithChrome([long]));

  assert.ok(chrome.detected().some((h) => h.text === long), 'it IS repeated across the site');
  assert.ok(!chrome.report().fingerprints.includes(fingerprint(long)), 'but nothing can hold it, so nothing strips it');

  const chunks = await chrome.siteWideChunks(async (texts) => texts.map(() => [0]));
  assert.ok(!infoText(chunks).includes(long));
  for (const c of chunks) assert.ok(c.content.length <= MAX_CHUNK_LEN + 200);

  // The rest of the site's chrome is unaffected — one oversized block does not
  // cost the footer its place.
  assert.ok(chunks[0].content.includes(FOOTER) && chunks[0].content.includes(RECAPTCHA));
});

test('splitSiteWide packs greedily by rank and tags why a block was dropped (LEO-170)', () => {
  const hit = (text, pages = 10) => ({ fp: fingerprint(text), text, pages, order: 0 });
  const long = blurb('mission', MAX_CHUNK_LEN + 1);

  const { groups, dropped } = splitSiteWide([hit('A plain repeated line with no information in it at all'), hit(long), hit(FOOTER)]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0][0].text, FOOTER, 'the info-bearing block is packed first');
  assert.deepEqual(dropped.map((d) => d.why), ['oversized']);
  assert.equal(dropped[0].text, long);

  assert.deepEqual(splitSiteWide([]), { groups: [], dropped: [] });

  // Enough 800-char blocks to need more chunks than the cap allows: the
  // overflow is tagged 'budget', not silently lost.
  const many = Array.from({ length: 3 * MAX_CHUNKS }, (_v, i) => hit(blurb(`b${String.fromCharCode(97 + i)}`, 800)));
  const big = splitSiteWide(many);
  assert.equal(big.groups.length, MAX_CHUNKS);
  assert.ok(big.dropped.length > 0);
  assert.ok(big.dropped.every((d) => d.why === 'budget'));
  assert.equal(big.groups.flat().length + big.dropped.length, many.length, 'every block is accounted for');
});

test('isBoilerplate only fires for a known fingerprint of an eligible block', () => {
  const cs = { boilerplate: new Set([fingerprint(RECAPTCHA), fingerprint('[H1] Our Staff')]) };
  assert.equal(isBoilerplate(RECAPTCHA, cs), true);
  assert.equal(isBoilerplate(`[SB]${RECAPTCHA}  `, cs), true, 'markers and whitespace do not change the fingerprint');
  assert.equal(isBoilerplate('[H1] Our Staff', cs), false, 'a heading is exempt even if its hash was stored');
  assert.equal(isBoilerplate(FOOTER, cs), false);
  assert.equal(isBoilerplate(RECAPTCHA, {}), false, 'no set means strip nothing');
  assert.equal(isBoilerplate(RECAPTCHA, { boilerplate: new Set() }), false);
});

test('a known block is stripped from a normal page chunk but its content is not', () => {
  const text = ['[H1] Events', RECAPTCHA, 'The fall picnic is on the third Saturday of September at the pavilion behind the church.', `[SB]${FOOTER}`].join('\n\n');
  const cs = { boilerplate: new Set([fingerprint(RECAPTCHA), fingerprint(FOOTER)]) };

  const before = chunkText(text, 'https://gbc.test/events', {});
  assert.ok(before.map((c) => c.content).join('\n').includes('reCAPTCHA'));

  const after = chunkText(text, 'https://gbc.test/events', cs);
  const body = after.map((c) => c.content).join('\n');
  assert.ok(!body.includes('reCAPTCHA'), 'site-wide notice gone');
  assert.ok(!body.includes('717) 555-0142'), 'site-wide footer gone');
  assert.ok(body.includes('fall picnic'), 'the page\'s own content is untouched');
  assert.ok(body.includes('Events'), 'the heading is untouched');
});

test('a known block is stripped from thin-page cards too (they skip the old dedup)', () => {
  const thin = [
    { url: 'https://gbc.test/staff/kelly-robinson', text: ['[H1] Kelly Robinson', '[SB]Senior Pastor', '[SB]kelly@gbc.test', RECAPTCHA, `[SB]${FOOTER}`].join('\n\n') },
    { url: 'https://gbc.test/staff/dana-k', text: ['[H1] Dana K', '[SB]Office Manager', '[SB]dana@gbc.test', RECAPTCHA, `[SB]${FOOTER}`].join('\n\n') },
  ];
  const cs = { boilerplate: new Set([fingerprint(RECAPTCHA), fingerprint(FOOTER)]) };

  const before = buildGroupChunks('https://gbc.test/staff/', thin, {}).map((c) => c.content).join('\n');
  assert.equal((before.match(/reCAPTCHA/g) || []).length, 2, 'today: once per card');

  const after = buildGroupChunks('https://gbc.test/staff/', thin, cs).map((c) => c.content).join('\n');
  assert.ok(!after.includes('reCAPTCHA'));
  assert.ok(!after.includes('717) 555-0142'));
  assert.ok(after.includes('Kelly Robinson') && after.includes('kelly@gbc.test'), 'the card keeps its name and email');
  assert.ok(after.includes('Senior Pastor') && after.includes('Office Manager'));
});

test('footer hours are stripped from every page and kept as their own site-wide chunk (LEO-167)', async () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test/', domain: 'gbc.test' });
  chrome.note(hoursSite());
  const fps = chrome.report().fingerprints;
  assert.ok(fps.includes(fingerprint(HOURS)), 'a repeated footer hours block IS site-wide chrome');

  // The premise. Once those fingerprints are in hand, keepPara removes the block
  // before chunkText hands its paragraph list to buildHoursChunk, so NO page can
  // produce an hours chunk — on any crawl after the first, force scrapes included.
  const pageText = ['[H1] Contact', 'The church office is open through the week and the quickest way to reach anyone is the phone number below.', `[SB]${HOURS}`].join('\n\n');
  const cs = { boilerplate: new Set(fps) };
  const labels = (chunks) => chunks.map((c) => c.label);
  assert.ok(labels(chunkText(pageText, 'https://gbc.test/contact', {})).includes('Hours'), 'without the strip the page produced one');
  assert.equal(labels(chunkText(pageText, 'https://gbc.test/contact', cs)).includes('Hours'), false, 'with it, no page does');

  // The fix: the site-wide pass emits it, alongside the 'Site-wide info' chunk.
  const asked = [];
  const chunks = await chrome.siteWideChunks(async (texts) => { asked.push(texts); return texts.map((_t, i) => [i]); });
  assert.equal(asked.length, 1, 'still ONE embedding call for the crawl');
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].label, 'Site-wide info');

  const hours = chunks[1];
  assert.equal(hours.label, 'Hours');
  assert.equal(hours.sectionH2, 'Hours');
  assert.equal(hours.pageH1, 'Site-wide info');
  assert.equal(hours.chunkIndex, 1);
  assert.equal(hours.url, chunks[0].url, 'same synthetic url — scrapePersist replaces them as one set');
  assert.equal(hours.url, siteWideUrlFor('https://gbc.test/'));
  assert.deepEqual(hours.embedding, [1]);
  assert.deepEqual(hours.sourceUrls, [hours.url]);
  assert.match(hours.content, /\[H2\] Hours/);
  assert.match(hours.content, /Monday - Saturday: 7 am - 2 pm/);
  assert.match(hours.content, /Sunday: 8 am - 2 pm/);
  // The point of a dedicated chunk is that nothing else rides along.
  assert.ok(!hours.content.includes('reCAPTCHA'));
  assert.ok(!hours.content.includes('Ministries'));
});

test('a day line and a time line in separate blocks still pair — page order, not rank (LEO-167)', async () => {
  // The cheerio path separates every block with a blank line, so the same footer
  // arrives as two one-line paragraphs. detected() returns them RANKED, and
  // ranked they sort apart ('9 am - 4 pm' first, 'Tuesday - Saturday' last),
  // which is exactly the ordering buildHoursChunk cannot pair.
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test/', domain: 'gbc.test' });
  chrome.note(hoursSite(['Tuesday - Saturday', '9 am - 4 pm'].join('\n\n')));

  const ranked = chrome.detected().map((h) => h.text);
  assert.ok(ranked.indexOf('9 am - 4 pm') < ranked.indexOf('Tuesday - Saturday'), 'ranked, the time line comes first');
  assert.equal(buildHoursChunk(ranked, 'https://gbc.test/#site-wide'), null, 'and ranked, nothing pairs');

  const chunks = await chrome.siteWideChunks(async (texts) => texts.map((_t, i) => [i]));
  assert.equal(chunks.length, 2, 'in page order it pairs');
  assert.match(chunks[1].content, /Tuesday - Saturday: 9 am - 4 pm/);
});

test('a site-wide block set with no hours yields the info chunk alone', async () => {
  const chrome = createChromeTracker({ baseUrl: 'https://gbc.test/', domain: 'gbc.test' });
  chrome.note(fixtureSite());
  const chunks = await chrome.siteWideChunks(async (texts) => texts.map(() => [0]));
  assert.deepEqual(chunks.map((c) => c.label), ['Site-wide info']);
});

test('cachedStructure reuses a stored Pass-1 answer and recomputes a stale one', async () => {
  let calls = 0;
  const compute = async () => { calls += 1; return { exclude: ['.fresh'], include: [] }; };

  const fresh = await cachedStructure(
    { pass1Exclude: ['.cached'], pass1Include: ['.main'], pass1At: new Date() }, compute);
  assert.deepEqual(fresh, { exclude: ['.cached'], include: ['.main'], cached: true });
  assert.equal(calls, 0, 'no Haiku call when the cache is warm');
  // A cache HIT must not re-stamp pass1At, or the 30-day expiry never arrives.
  assert.deepEqual(Object.keys(chromeUpdate({ pass1Filters: fresh })), []);

  const old = new Date(Date.now() - (PASS1_MAX_AGE_DAYS + 1) * 86_400_000);
  assert.deepEqual(await cachedStructure({ pass1Exclude: ['.cached'], pass1At: old }, compute), { exclude: ['.fresh'], include: [] });
  assert.equal(calls, 1, 'an expired cache is recomputed');

  assert.deepEqual(await cachedStructure(null, compute), { exclude: ['.fresh'], include: [] });
  assert.deepEqual(await cachedStructure({ pass1Exclude: [], pass1Include: [] }, compute), { exclude: ['.fresh'], include: [] });
  assert.equal(calls, 3);
});

test('chromeUpdate writes dotted keys and omits the half it was not given', () => {
  const both = chromeUpdate({ siteChrome: { fingerprints: ['a'], blocks: ['A'], pageCount: 9 }, pass1Filters: { exclude: ['.x'], include: [] } });
  assert.deepEqual(both['siteChrome.fingerprints'], ['a']);
  assert.deepEqual(both['siteChrome.blocks'], ['A']);
  assert.equal(both['siteChrome.pageCount'], 9);
  assert.deepEqual(both['siteChrome.pass1Exclude'], ['.x']);
  assert.ok(both['siteChrome.at'] instanceof Date && both['siteChrome.pass1At'] instanceof Date);

  // A crawl whose Pass 1 found nothing must not blank the stored selectors.
  const chromeOnly = chromeUpdate({ siteChrome: { fingerprints: [], blocks: [], pageCount: 2 }, pass1Filters: { exclude: [], include: [] } });
  assert.deepEqual(Object.keys(chromeOnly).sort(), ['siteChrome.at', 'siteChrome.blocks', 'siteChrome.fingerprints', 'siteChrome.pageCount']);
  assert.deepEqual(chromeUpdate({}), {});
  assert.deepEqual(chromeUpdate(), {}, 'and no argument at all is not a write either');
  assert.deepEqual(chromeUpdate({ pass1Filters: { exclude: ['.y'] } })['siteChrome.pass1Exclude'], ['.y']);
});
