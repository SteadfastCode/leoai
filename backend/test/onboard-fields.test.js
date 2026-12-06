// Malformed signup bodies must be a 400, never a process restart (LEO-154).
//
// POST /auth/onboard checked its required fields for TRUTHINESS only:
//
//   if (!name || !email || !password || !alphaCode || !domain) ... 400
//   const codeValue = String(alphaCode).trim();
//   const signupEmail = email.trim();        // <- OUTSIDE the try/catch
//
// A value that is non-string but truthy sails past that check, so
// `{"email": 42}` or `{"email": ["a@b.c"]}` reached `email.trim()` and threw a
// TypeError in the synchronous prelude of an async Express 4 handler. Express 4
// does not catch a rejected handler, and backend/index.js installs no
// `unhandledRejection` handler, so one unauthenticated malformed POST killed
// the whole backend process. `String(alphaCode)` was the same vector by another
// door: `String({"toString": "x"})` throws "Cannot convert object to primitive
// value" because neither toString nor valueOf yields a primitive.
//
// Note what the route tests below prove by simply COMPLETING: before the fix
// the unhandled rejection takes this test process down with it, so the first
// malformed request fails the file outright rather than returning a status.
//
// Drives the REAL auth router over HTTP against in-memory MongoDB, with the
// notifications service stubbed (auth.js pulls sendEmailRaw for the password
// reset flow; the real one drags in twilio/resend clients).
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');

function stubModule(resolvedPath, exportsObject) {
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: exportsObject,
  };
}

const srcDir = path.join(__dirname, '..', 'src');

stubModule(require.resolve(path.join(srcDir, 'services', 'notifications.js')), {
  sendEmailRaw: async () => {},
});

const { fieldCheck, REQUIRED } = require('../src/services/onboard');

// ---------------------------------------------------------------------------
// The pure rule — no database
// ---------------------------------------------------------------------------

const GOOD = {
  name: 'Signer',
  email: 'signer@example.com',
  password: 'longenough1',
  alphaCode: 'ALPHA-OPEN',
  domain: 'fresh.example.com',
};

test('fieldCheck passes a well-formed body, extra fields and all', () => {
  assert.deepEqual(fieldCheck(GOOD), { ok: true });
  assert.deepEqual(
    fieldCheck({ ...GOOD, businessName: 'Fresh Biz', ownerPhone: '+15551234567', quotaAlertChannels: ['email'] }),
    { ok: true },
  );
  // Untrimmed but non-blank is fine — the route trims what it uses.
  assert.deepEqual(fieldCheck({ ...GOOD, email: '  signer@example.com  ' }), { ok: true });
});

test('fieldCheck refuses a missing field with the message the form always got', () => {
  for (const field of ['name', 'email', 'password', 'alphaCode', 'domain']) {
    const body = { ...GOOD };
    delete body[field];
    const r = fieldCheck(body);
    assert.equal(r.ok, false, `expected missing ${field} to be refused`);
    assert.equal(r.status, 400);
    assert.equal(r.error, REQUIRED);
    assert.equal(r.reason, `${field}-missing`);

    assert.equal(fieldCheck({ ...GOOD, [field]: null }).reason, `${field}-missing`);
  }
});

test('fieldCheck refuses an empty or whitespace-only field', () => {
  for (const field of ['name', 'email', 'password', 'alphaCode', 'domain']) {
    assert.equal(fieldCheck({ ...GOOD, [field]: '' }).reason, `${field}-blank`);
    assert.equal(fieldCheck({ ...GOOD, [field]: '   ' }).reason, `${field}-blank`);
    assert.equal(fieldCheck({ ...GOOD, [field]: '\t\n' }).error, REQUIRED);
  }
});

test('fieldCheck refuses a truthy non-string — the value that used to crash the process', () => {
  for (const field of ['name', 'email', 'password', 'alphaCode', 'domain']) {
    for (const value of [42, true, ['a@b.c'], {}, { toString: 'x' }, [], 0, false]) {
      const r = fieldCheck({ ...GOOD, [field]: value });
      assert.equal(r.ok, false, `expected ${field}=${JSON.stringify(value)} to be refused`);
      assert.equal(r.status, 400);
      assert.equal(r.reason, `${field}-type`);
      assert.match(r.error, new RegExp(`^${field} must be text$`));
    }
  }
});

test('fieldCheck never throws, whatever it is handed', () => {
  for (const body of [undefined, null, '', 'string', 42, [], [1, 2, 3], {}, Object.create(null)]) {
    const r = fieldCheck(body);
    assert.equal(r.ok, false, `expected ${JSON.stringify(body)} to be refused`);
    assert.equal(r.status, 400);
  }
});

test('fieldCheck reports the FIRST problem it finds, in field order', () => {
  // Both bad: the answer names `name`, so a client fixes one thing at a time
  // in a stable order rather than seeing the message move around.
  assert.equal(fieldCheck({ ...GOOD, name: 7, email: 7 }).reason, 'name-type');
  assert.equal(fieldCheck({ ...GOOD, email: 7, domain: 7 }).reason, 'email-type');
});

// ---------------------------------------------------------------------------
// The real route over in-memory MongoDB
// ---------------------------------------------------------------------------

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');

const authRouter = require('../src/routes/auth');
const User = require('../src/models/User');
const Code = require('../src/models/Code');
const Entity = require('../src/models/Entity');

test('POST /auth/onboard survives a malformed body', async (t) => {
  const mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const onboard = (body) => fetch(`${baseUrl}/auth/onboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const signup = (over = {}) => ({ ...GOOD, businessName: 'Fresh Biz', ...over });

  await Code.create({ code: 'ALPHA-OPEN', type: 'alpha', active: true, maxUses: null });

  await t.test('a non-string email is a 400 and the server is still answering', async () => {
    for (const email of [42, ['a@b.c'], { address: 'a@b.c' }, true]) {
      const r = await onboard(signup({ email }));
      assert.equal(r.status, 400, `email=${JSON.stringify(email)}`);
      assert.equal((await r.json()).error, 'email must be text');
    }

    // The process is alive: before the fix the TypeError above was an unhandled
    // rejection and there was nothing left to answer this.
    const alive = await fetch(`${baseUrl}/auth/onboard`, { method: 'POST' });
    assert.equal(alive.status, 400);
  });

  await t.test('an alphaCode whose String() throws is a 400, not a crash', async () => {
    // String({toString: 'x'}) -> TypeError: Cannot convert object to primitive
    // value, thrown by the defensive coercion that LEO-108 added.
    const r = await onboard(signup({ alphaCode: { toString: 'x' } }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'alphaCode must be text');
  });

  await t.test('a non-string name, password or domain is a 400 too', async () => {
    for (const [field, value] of [['name', 7], ['password', ['pw']], ['domain', 1], ['alphaCode', []]]) {
      const r = await onboard(signup({ [field]: value }));
      assert.equal(r.status, 400, `${field}=${JSON.stringify(value)}`);
      assert.equal((await r.json()).error, `${field} must be text`);
    }
  });

  await t.test('a malformed body creates nothing and burns no alpha-code use', async () => {
    assert.equal(await User.countDocuments({}), 0, 'no User created');
    assert.equal(await Entity.countDocuments({}), 0, 'no Entity created');
    const code = await Code.findOne({ code: 'ALPHA-OPEN' }).lean();
    assert.equal(code.useCount, 0, 'the code was never reached');
    assert.deepEqual(code.usedBy, []);
  });

  await t.test('a missing field still answers with the message it always did', async () => {
    const body = signup();
    delete body.password;
    const r = await onboard(body);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, REQUIRED);
  });

  await t.test('a whitespace-only email is refused rather than stored blank', async () => {
    const r = await onboard(signup({ email: '   ' }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, REQUIRED);
    assert.equal(await User.countDocuments({}), 0);
  });

  await t.test('a well-formed signup still onboards, untrimmed email and all', async () => {
    const r = await onboard(signup({ email: '  signer@example.com  ', domain: 'fresh.example.com' }));
    assert.equal(r.status, 201);
    const j = await r.json();
    assert.ok(j.accessToken && j.refreshToken, 'tokens are returned');

    const user = await User.findOne({}).lean();
    assert.equal(user.email, 'signer@example.com', 'email trimmed before it was stored');
    const entity = await Entity.findOne({ domain: 'fresh.example.com' }).lean();
    assert.equal(entity.ownerEmail, 'signer@example.com');
    assert.equal((await Code.findOne({ code: 'ALPHA-OPEN' }).lean()).useCount, 1);
  });

  await mongoose.disconnect();
  await mongod.stop();
  server.close();
});
