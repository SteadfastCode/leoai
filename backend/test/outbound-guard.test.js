// The outbound fetch guard: no hop reaches a host that is not public (LEO-152).
//
// Three layers, tested separately because they fail separately:
//   * the address tables — pure, no network, no DNS;
//   * safeGet's redirect loop — an injected request and resolver, so a hop to
//     an internal host is refused even though the first hop was fine;
//   * the real thing — one test drives real axios at a real loopback server and
//     asserts the server is never touched. That is the only layer that can
//     prove the guard is actually wired into the socket.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  safeGet,
  assertPublicHost,
  isBlockedAddress,
  blockedHostName,
  isBlockedError,
  blockedReason,
  MAX_HOPS,
} = require('../src/services/outboundGuard');

// ── Address tables ─────────────────────────────────────────────────────────

test('the addresses an SSRF actually aims at are all refused', () => {
  const refused = {
    '127.0.0.1': 'loopback',
    '127.1.2.3': 'loopback',
    '169.254.169.254': 'link-local',   // AWS/GCP/Azure instance metadata
    '10.0.0.5': 'private',
    '172.16.0.1': 'private',
    '172.31.255.254': 'private',
    '192.168.1.1': 'private',
    '100.64.0.1': 'cgnat',
    '0.0.0.0': 'this-host',
    '255.255.255.255': 'multicast-or-reserved',
    '224.0.0.1': 'multicast-or-reserved',
    '::1': 'loopback',
    '::': 'this-host',
    '::ffff:127.0.0.1': 'loopback',    // the v4 table must see through the mapping
    '::ffff:169.254.169.254': 'link-local',
    '[::1]': 'loopback',
    'fd00::1': 'not-global-unicast',   // unique local
    'fe80::1': 'not-global-unicast',   // link-local
    'ff02::1': 'not-global-unicast',   // multicast
    '2001:db8::1': 'documentation',
    '2002:7f00:1::': '6to4',
    '64:ff9b::127.0.0.1': 'loopback',  // NAT64 onto loopback
  };
  for (const [address, reason] of Object.entries(refused)) {
    assert.equal(isBlockedAddress(address), reason, `expected ${address} to be refused as ${reason}`);
  }
});

test('ordinary public addresses are allowed', () => {
  for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.0.1', '172.32.0.1', '2606:4700::1111', '::ffff:1.1.1.1']) {
    assert.equal(isBlockedAddress(address), null, `expected ${address} to be allowed`);
  }
});

test('a host written as an internal literal, or localhost, needs no lookup', () => {
  assert.equal(blockedHostName('127.0.0.1'), 'loopback');
  assert.equal(blockedHostName('[::1]'), 'loopback');
  assert.equal(blockedHostName('169.254.169.254'), 'link-local');
  assert.equal(blockedHostName('localhost'), 'localhost');
  assert.equal(blockedHostName('LocalHost.'), 'localhost');
  assert.equal(blockedHostName('db.localhost'), 'localhost');
  assert.equal(blockedHostName(''), 'empty-host');
  assert.equal(blockedHostName('cdn.example.org'), null, 'a name still has to be resolved');
  assert.equal(blockedHostName('1.1.1.1'), null);
});

// ── Resolution ─────────────────────────────────────────────────────────────

test('one private answer among public ones refuses the whole host', async () => {
  const resolve = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  await assert.rejects(
    () => assertPublicHost('rebind.example', { resolve }),
    (err) => {
      assert.ok(isBlockedError(err));
      assert.equal(blockedReason(err), 'loopback:rebind.example->127.0.0.1');
      return true;
    }
  );
});

test('a host that resolves to public addresses comes back with them', async () => {
  const entries = await assertPublicHost('cdn.example.org', {
    resolve: async () => [{ address: '93.184.216.34', family: 4 }, '2606:4700::1111'],
  });
  assert.deepEqual(entries, [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:4700::1111', family: 6 },
  ]);
});

test('a lookup failure is a fetch error, not a refusal', async () => {
  await assert.rejects(
    () => assertPublicHost('nope.example', { resolve: async () => { const e = new Error('nope'); e.code = 'ENOTFOUND'; throw e; } }),
    (err) => {
      assert.equal(isBlockedError(err), false, 'ENOTFOUND is not the guard saying no');
      assert.equal(err.code, 'ENOTFOUND');
      return true;
    }
  );
});

test('a host that resolves to nothing is refused', async () => {
  await assert.rejects(
    () => assertPublicHost('empty.example', { resolve: async () => [] }),
    (err) => isBlockedError(err) && blockedReason(err) === 'no-address:empty.example'
  );
});

// ── safeGet: the redirect loop ─────────────────────────────────────────────

const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];
const ok = (data = 'body') => ({ status: 200, headers: { 'content-type': 'text/plain' }, data });
const redirectTo = (location, status = 302) => ({ status, headers: { Location: location }, data: '' });

test('each redirect hop is resolved and checked, not just the link', async () => {
  const asked = [];
  const request = async (url) => {
    asked.push(url);
    if (url === 'https://cdn.example.org/x.pdf') return redirectTo('http://169.254.169.254/latest/meta-data/');
    return ok();
  };
  await assert.rejects(
    () => safeGet('https://cdn.example.org/x.pdf', {}, { request, resolve: PUBLIC }),
    (err) => {
      assert.ok(isBlockedError(err));
      assert.equal(blockedReason(err), 'link-local:169.254.169.254');
      return true;
    }
  );
  assert.deepEqual(asked, ['https://cdn.example.org/x.pdf'], 'the metadata service was never asked');
});

test('a redirect to a host that only resolves internally is refused too', async () => {
  const asked = [];
  const request = async (url) => {
    asked.push(url);
    return url.includes('x.pdf') ? redirectTo('https://intranet.example/wiki') : ok();
  };
  const resolve = async (host) => (host === 'intranet.example'
    ? [{ address: '10.1.2.3', family: 4 }]
    : [{ address: '93.184.216.34', family: 4 }]);

  await assert.rejects(
    () => safeGet('https://cdn.example.org/x.pdf', {}, { request, resolve }),
    (err) => isBlockedError(err) && blockedReason(err) === 'private:intranet.example->10.1.2.3'
  );
  assert.deepEqual(asked, ['https://cdn.example.org/x.pdf']);
});

test('a legitimate redirect chain to a public CDN is followed and returned', async () => {
  const asked = [];
  const request = async (url, config) => {
    asked.push(url);
    assert.equal(config.maxRedirects, 0, 'axios must not follow hops behind the guard');
    assert.equal(typeof config.lookup, 'function', 'the socket is pinned to a checked address');
    assert.equal(config.timeout, 15000, 'the caller\'s config is kept');
    if (asked.length === 1) return redirectTo('/files/signed/abc123');
    if (asked.length === 2) return redirectTo('https://files.example.net/signed/abc123?sig=x', 307);
    return ok('%PDF-1.4');
  };
  const res = await safeGet('https://cdn.example.org/brochure.pdf', { timeout: 15000 }, { request, resolve: PUBLIC });
  assert.equal(res.data, '%PDF-1.4');
  assert.deepEqual(asked, [
    'https://cdn.example.org/brochure.pdf',
    'https://cdn.example.org/files/signed/abc123',
    'https://files.example.net/signed/abc123?sig=x',
  ]);
});

test('the hop limit holds, and a 3xx with no Location is handed back as it came', async () => {
  let hops = 0;
  await assert.rejects(
    () => safeGet('https://cdn.example.org/a.pdf', {}, {
      request: async () => { hops++; return redirectTo(`https://cdn.example.org/a.pdf?n=${hops}`); },
      resolve: PUBLIC,
    }),
    (err) => isBlockedError(err) && blockedReason(err).startsWith('too-many-redirects:')
  );
  assert.equal(hops, MAX_HOPS + 1, 'the first request plus MAX_HOPS redirects');

  const res = await safeGet('https://cdn.example.org/a.pdf', {}, {
    request: async () => ({ status: 302, headers: {}, data: '' }),
    resolve: PUBLIC,
  });
  assert.equal(res.status, 302);
});

test('a redirect off http(s), and a link at an internal literal, are refused', async () => {
  const cases = [
    ['https://cdn.example.org/a.pdf', async () => redirectTo('file:///etc/passwd'), 'scheme:file:'],
    ['https://cdn.example.org/a.pdf', async () => redirectTo('gopher://x/1'), 'scheme:gopher:'],
    ['http://127.0.0.1:9200/a.pdf', async () => ok(), 'loopback:127.0.0.1'],
    ['http://[::1]:5984/a.pdf', async () => ok(), 'loopback:[::1]'],
    ['not-a-url', async () => ok(), 'bad-url:not-a-url'],
  ];
  for (const [url, request, reason] of cases) {
    await assert.rejects(
      () => safeGet(url, {}, { request, resolve: PUBLIC }),
      (err) => {
        assert.ok(isBlockedError(err), `expected ${url} to be refused`);
        assert.equal(blockedReason(err), reason);
        return true;
      }
    );
  }
});

test('a 4xx still rejects with its response, so callers keep reading the status', async () => {
  const request = async () => {
    const err = new Error('Request failed with status code 404');
    err.response = { status: 404 };
    throw err;
  };
  await assert.rejects(
    () => safeGet('https://cdn.example.org/gone.pdf', {}, { request, resolve: PUBLIC }),
    (err) => err.response.status === 404 && !isBlockedError(err)
  );
});

// ── The real transport ─────────────────────────────────────────────────────

test('real axios never opens the socket to a host that resolves internally', async () => {
  const server = http.createServer((req, res) => {
    server.hits++;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('internal secrets');
  });
  server.hits = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // The literal is refused before the request is even built, and comes back
    // through the document pipeline as a skip rather than a thrown crawl.
    const { fetchLinkedDoc, httpGet } = require('../src/services/linkedDocs');
    const direct = await fetchLinkedDoc({
      kind: 'pdf',
      docUrl: `http://127.0.0.1:${port}/x.pdf`,
      fetchUrl: `http://127.0.0.1:${port}/x.pdf`,
    });
    assert.equal(direct.skip, 'blocked:loopback:127.0.0.1');

    // ...and a NAME that answers with that address is refused by the lookup the
    // real request is handed — the only check a DNS rebind cannot outrun. This
    // goes through linkedDocs' own httpGet, so it is the real request config.
    await assert.rejects(
      () => httpGet(`http://brochures.example:${port}/x.pdf`, {
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
      (err) => isBlockedError(err)
    );

    assert.equal(server.hits, 0, 'the loopback server was never contacted');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
