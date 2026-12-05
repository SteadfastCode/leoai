// Outbound fetch guard — the resolved address, re-checked on every hop (LEO-152).
//
// linkedDocs.js (LEO-144) is the first code path in this backend that fetches a
// host OUTSIDE the entity's own domain. Its document gate — a `.pdf` pathname,
// or a Google Drive/Docs host — was applied to the LINK the crawl found and to
// nothing else, while the fetch itself followed up to 5 redirects with no
// further check. So a crawled page carrying
//
//     <a href="https://somehost.example/x.pdf">Download brochure</a>
//
// made the backend GET whatever that host's 302 pointed at: http://127.0.0.1:9200/,
// http://169.254.169.254/latest/meta-data/iam/security-credentials/, a
// private-network admin panel. Anything that comes back as text/* or json is
// chunked, embedded into the entity's knowledge base and readable by anyone who
// opens the widget and asks for it. A `.pdf` link aimed straight AT one of those
// addresses needed no redirect at all — classifyDocLink took any host.
//
// What this module does, in the order that the order matters:
//
//   1. The host is refused before any connection when it is written as a
//      literal address in a range that is not globally reachable, or is
//      localhost.
//   2. Every name is resolved and EVERY address it answers with must be public.
//      One private answer refuses the host: a round-robin that mixes a public
//      and a private address is exactly how this walks past a check that only
//      looks at the first.
//   3. The connection is pinned to addresses that passed, by handing the request
//      the same validated `lookup`. Resolving and then connecting separately
//      leaves a window where a name with a 0-second TTL answers publicly for
//      the check and privately for the socket (DNS rebinding).
//   4. Redirects are followed HERE, one hop at a time, with 1-3 applied again to
//      every hop. axios/follow-redirects does them inside one call, where a
//      guard can only ever see the first URL.
//
// Deliberately NOT here: the document gate itself. A real brochure link often
// redirects to a signed CDN url with no `.pdf` in its path, so re-applying the
// pathname test per hop would refuse real documents; what the final response is
// allowed to BE stays with the caller's content-type check.
//
// The IPv4 ranges are the IANA special-purpose ones: this-host, loopback,
// link-local (cloud metadata lives at 169.254.169.254), the three private
// blocks, CGNAT, IETF protocol assignments, benchmarking, documentation, the
// 6to4 relay anycast prefix, multicast and reserved. IPv6 is the other way
// round — only global unicast 2000::/3 is allowed, with Teredo, 6to4,
// documentation and the discard prefix carved back out — and any IPv4-mapped,
// IPv4-compatible or NAT64 address is unwrapped and judged as the IPv4 address
// it carries, so `::ffff:127.0.0.1` cannot smuggle loopback past the v4 table.
//
// Scope: this guards fetches of links found on a crawled page. scraper.js and
// robots.js fetch the entity's OWN domain, which its owner already controls.
//
// Debug tiers — OUTBOUND_GUARD_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per refusal naming the SOURCE of it — the host
//                   asked for and the address and range that failed
//   normal          adds one line per redirect hop followed, with the url that
//                   sent it and the status
//   verbose         adds every host allowed with the addresses it resolved to
//
// Unit-tested in backend/test/outbound-guard.test.js.

const axios = require('axios');
const dns = require('node:dns').promises;
const net = require('node:net');

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.OUTBOUND_GUARD_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[OutboundGuard] ${message}`);
}

// Marks every refusal this module makes, so a caller can tell "we would not
// fetch that" apart from "the fetch failed".
const BLOCKED_CODE = 'ELEOBLOCKED';
const MAX_HOPS = 5;
// dns.lookup has no timeout of its own, and the pre-flight resolve happens
// outside the request's timeout. A stuck resolver must not hang a crawl.
const DNS_TIMEOUT_MS = 5000;

function blocked(reason) {
  return Object.assign(new Error(`blocked:${reason}`), { code: BLOCKED_CODE, blockedReason: reason });
}

/** True when `err` is this module refusing a fetch, however it was wrapped. */
function isBlockedError(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (e.code === BLOCKED_CODE || typeof e.blockedReason === 'string') return true;
  }
  return false;
}

/** The refusal reason out of such an error — 'loopback:127.0.0.1', say. */
function blockedReason(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (typeof e.blockedReason === 'string') return e.blockedReason;
  }
  return 'address';
}

// ── Address ranges ─────────────────────────────────────────────────────────

const BLOCKED_V4 = [
  ['0.0.0.0', 8, 'this-host'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'cgnat'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local'],
  ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'ietf-protocol'],
  ['192.0.2.0', 24, 'documentation'],
  ['192.88.99.0', 24, '6to4-relay'],
  ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'benchmarking'],
  ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'],
  ['224.0.0.0', 3, 'multicast-or-reserved'],
];

function v4ToInt(ip) {
  const p = ip.split('.').map(Number);
  return p[0] * 2 ** 24 + p[1] * 2 ** 16 + p[2] * 256 + p[3];
}

/** @returns {string|null} the range that refuses this IPv4 address, or null. */
function blockedV4(ip) {
  if (!net.isIPv4(ip)) return 'unparsable';
  const value = v4ToInt(ip);
  for (const [base, bits, reason] of BLOCKED_V4) {
    const size = 2 ** (32 - bits);
    if (Math.floor(value / size) === Math.floor(v4ToInt(base) / size)) return reason;
  }
  return null;
}

/** An IPv6 address as 16 bytes, embedded IPv4 included. null if unparsable. */
function v6Bytes(address) {
  let text = String(address).split('%')[0];
  if (!net.isIPv6(text)) return null;

  // ::ffff:1.2.3.4 — park the dotted quad, expand the rest, then write it back.
  let quad = null;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null;
    quad = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...new Array(fill).fill('0'), ...rest];
  if (groups.length !== 8) return null;

  const bytes = [];
  for (const group of groups) {
    const n = parseInt(group, 16);
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) return null;
    bytes.push((n >> 8) & 0xff, n & 0xff);
  }
  if (quad) for (let i = 0; i < 4; i++) bytes[12 + i] = quad[i];
  return bytes;
}

/** @returns {string|null} the range that refuses these 16 bytes, or null. */
function blockedV6(b) {
  const zero = (from, to) => {
    for (let i = from; i <= to; i++) if (b[i] !== 0) return false;
    return true;
  };
  const embedded = () => b.slice(12).join('.');

  if (zero(0, 14) && b[15] === 1) return 'loopback';                                      // ::1 by its own name
  if (zero(0, 9) && b[10] === 0xff && b[11] === 0xff) return blockedV4(embedded());       // ::ffff:a.b.c.d
  if (zero(0, 11)) return blockedV4(embedded()) || 'ipv4-compatible';                     // ::, ::1, ::a.b.c.d
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 11)) {
    return blockedV4(embedded());                                                         // 64:ff9b::/96 NAT64
  }
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 7)) return 'discard';                      // 100::/64
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return 'teredo';   // 2001::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return 'documentation';
  if (b[0] === 0x20 && b[1] === 0x02) return '6to4';                                       // 2002::/16
  if ((b[0] & 0xe0) !== 0x20) return 'not-global-unicast';  // fc00::/7, fe80::/10, ff00::/8, everything else
  return null;
}

/**
 * Is this address one we refuse to connect to?
 *
 * @param {string} address an IPv4 or IPv6 address, zone id and brackets ok
 * @returns {string|null} the reason it is refused, or null when it is public
 */
function isBlockedAddress(address) {
  const ip = String(address ?? '').trim().replace(/^\[/, '').replace(/\]$/, '').split('%')[0];
  if (net.isIPv4(ip)) return blockedV4(ip);
  if (net.isIPv6(ip)) {
    const bytes = v6Bytes(ip);
    return bytes ? blockedV6(bytes) : 'unparsable';
  }
  return 'not-an-address';
}

/**
 * The synchronous half: a host we can refuse without resolving anything.
 *
 * @returns {string|null} the reason, or null when the host needs a lookup
 */
function blockedHostName(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '');
  const bare = host.replace(/^\[/, '').replace(/\]$/, '');
  if (!bare) return 'empty-host';
  if (bare === 'localhost' || bare.endsWith('.localhost')) return 'localhost';
  if (net.isIP(bare)) return isBlockedAddress(bare);
  return null;
}

// ── Resolution ─────────────────────────────────────────────────────────────

function withTimeout(promise, ms, reason) {
  let timer;
  const bell = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(reason), { code: 'ETIMEDOUT' })), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, bell]).finally(() => clearTimeout(timer));
}

const defaultResolve = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

function toEntries(answer) {
  const list = Array.isArray(answer) ? answer : [answer];
  return list
    .filter(Boolean)
    .map((entry) => (typeof entry === 'string' ? { address: entry } : entry))
    .filter((entry) => entry.address)
    .map((entry) => ({
      address: String(entry.address),
      family: Number(entry.family) || (net.isIPv6(String(entry.address)) ? 6 : 4),
    }));
}

/**
 * Resolve one host and insist every address it answers with is public.
 *
 * @param {string} hostname
 * @param {object} deps `{ resolve }` — injected by the tests
 * @returns {Promise<{address: string, family: number}[]>} the checked addresses
 * @throws a blocked error (see isBlockedError) for a refused host; a plain
 *   error, code intact, when the lookup itself failed
 */
async function assertPublicHost(hostname, deps = {}) {
  const { resolve = defaultResolve } = deps;
  const literal = blockedHostName(hostname);
  if (literal) {
    debug('light', `refused ${hostname} — source: the host itself is ${literal}, nothing resolved`);
    throw blocked(`${literal}:${hostname}`);
  }

  let answer;
  try {
    answer = await withTimeout(resolve(hostname), DNS_TIMEOUT_MS, `dns lookup of ${hostname} timed out`);
  } catch (err) {
    throw Object.assign(new Error(`dns:${err?.code || err?.message || 'failed'}`), { code: err?.code || 'EAI_AGAIN' });
  }

  const entries = toEntries(answer);
  if (entries.length === 0) throw blocked(`no-address:${hostname}`);
  for (const entry of entries) {
    const reason = isBlockedAddress(entry.address);
    if (reason) {
      debug('light', `refused ${hostname} — source: it resolves to ${entry.address}, which is ${reason}`);
      throw blocked(`${reason}:${hostname}->${entry.address}`);
    }
  }
  debug('verbose', `allowed ${hostname} — resolved to ${entries.map((e) => e.address).join(', ')}`);
  return entries;
}

/**
 * A `lookup` for http.request: the socket only ever gets addresses that passed.
 * Callback-shaped on purpose — axios hands a 3-arg lookup straight to Node.
 */
function makeLookup(deps = {}) {
  return function guardedLookup(hostname, options, callback) {
    const done = typeof callback === 'function' ? callback : options;
    const opts = typeof callback === 'function' ? options || {} : {};
    assertPublicHost(hostname, deps).then(
      (entries) => (opts.all ? done(null, entries) : done(null, entries[0].address, entries[0].family)),
      (err) => done(err)
    );
  };
}

// ── Guarded GET ────────────────────────────────────────────────────────────

function parseTarget(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw blocked(`bad-url:${url}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw blocked(`scheme:${u.protocol}`);
  return u;
}

function headerValue(res, name) {
  const headers = res?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name) ?? null;
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
  }
  return null;
}

/**
 * GET a url, refusing any hop that is not a public host.
 *
 * `maxRedirects`, `lookup` and `validateStatus` in `config` are overridden: the
 * hops belong to this function, and a 3xx has to come back as a response for it
 * to read Location. A 4xx/5xx still rejects exactly as an unguarded axios GET
 * does, so a caller reading `err.response.status` keeps working.
 *
 * @param {string} url
 * @param {object} config axios request config — timeout, caps, headers
 * @param {object} deps `{ request, resolve, maxHops }` — injected by the tests
 * @returns {Promise<object>} the axios response of the last hop
 */
async function safeGet(url, config = {}, deps = {}) {
  const { request = axios.get, maxHops = MAX_HOPS } = deps;
  const lookup = makeLookup(deps);
  let target = String(url);

  for (let hop = 0; ; hop++) {
    const parsed = parseTarget(target);
    await assertPublicHost(parsed.hostname, deps);

    const res = await request(target, {
      ...config,
      maxRedirects: 0,
      lookup,
      validateStatus: (status) => status >= 200 && status < 400,
    });

    const status = Number(res?.status ?? 200);
    const location = status >= 300 && status < 400 ? headerValue(res, 'location') : null;
    if (!location) return res; // a 3xx with nowhere to go is the caller's http_3xx
    if (hop >= maxHops) throw blocked(`too-many-redirects:${target}`);

    let next;
    try {
      next = new URL(String(location), target).href;
    } catch {
      throw blocked(`bad-redirect:${location}`);
    }
    debug('normal', `hop ${hop + 1} — source: ${target} answered ${status}, following to ${next}`);
    target = next;
  }
}

module.exports = {
  safeGet,
  assertPublicHost,
  isBlockedAddress,
  blockedHostName,
  isBlockedError,
  blockedReason,
  makeLookup,
  BLOCKED_CODE,
  MAX_HOPS,
  DNS_TIMEOUT_MS,
};
