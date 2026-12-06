// The legacy second signup door: POST /auth/register (LEO-156).
//
// /auth/onboard got locks over LEO-108/154/155 — a one-shot alpha-code consume,
// a domain claim taken by INSERT so two signups cannot both win it, and a
// hardcoded `roles: ['owner']`. /auth/register, public and unauthenticated in
// the same file, had NONE of them: it took `entityDomain` and `role` straight
// off the body and wrote `memberships: [{ entityDomain, roles: [role ||
// 'owner'] }]`. So a stranger could claim a live entity's domain and receive
// owner on its conversations, settings and billing, or self-assign
// `superadmin` (`isSuperAdmin()` is true when ANY membership for ANY domain
// holds that string) — in ONE request, with no alpha code, past every guard
// /onboard exists to be.
//
// Both doors now call the same `signup()`, so what is asserted here is that the
// locks are reached THROUGH /register, not merely that /register has its own
// copy of them: a copy is what drifted in the first place.
//
// The pure rule runs with no DB; the route tests drive the REAL auth router
// over HTTP against in-memory MongoDB, with the notifications service stubbed
// (auth.js pulls sendEmailRaw for password reset; the real one drags in
// twilio/resend clients).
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

const { registerDoorCheck, ROLE_NOT_CHOSEN } = require('../src/services/onboard');

// ---------------------------------------------------------------------------
// The pure rule — no database
// ---------------------------------------------------------------------------

test('registerDoorCheck maps entityDomain onto the field signup() actually reads', () => {
  const r = registerDoorCheck({ name: 'A', entityDomain: 'example.com' });
  assert.equal(r.ok, true);
  assert.equal(r.body.domain, 'example.com');
  // Everything else is carried through untouched.
  assert.equal(r.body.name, 'A');
});

test('registerDoorCheck prefers domain when a body carries both', () => {
  // The value checked must be the value written — one field, no split-brain.
  const r = registerDoorCheck({ domain: 'mine.com', entityDomain: 'victim.com' });
  assert.equal(r.body.domain, 'mine.com');

  // A blank `domain` is not a choice, so the legacy field still wins.
  assert.equal(registerDoorCheck({ domain: '   ', entityDomain: 'legacy.com' }).body.domain, 'legacy.com');
  assert.equal(registerDoorCheck({ domain: '', entityDomain: 'legacy.com' }).body.domain, 'legacy.com');
});

test("registerDoorCheck refuses 'superadmin' by name", () => {
  const r = registerDoorCheck({ entityDomain: 'example.com', role: 'superadmin' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
  // The reason names WHY, not which role: the verdict this door now forwards
  // comes from services/team.js, which is the one place the role is named
  // (LEO-127). See test/role-doors.test.js.
  assert.equal(r.reason, 'never-assignable');
  assert.match(r.error, /superadmin/);
});

test('registerDoorCheck refuses every role a signup does not get', () => {
  for (const role of ['agent', 'admin', 'viewer', 'nonsense']) {
    const r = registerDoorCheck({ entityDomain: 'example.com', role });
    assert.equal(r.ok, false, `expected ${role} to be refused`);
    assert.equal(r.status, 400);
    assert.equal(r.reason, 'role-not-owner');
    assert.equal(r.error, ROLE_NOT_CHOSEN);
    // Refused by name rather than silently downgraded to owner.
    assert.match(r.error, /invite/i);
  }
});

test('registerDoorCheck allows an absent role and the owner it would have written anyway', () => {
  for (const role of [undefined, null, '', 'owner']) {
    const r = registerDoorCheck({ entityDomain: 'example.com', role });
    assert.equal(r.ok, true, `expected ${JSON.stringify(role)} to pass`);
  }
});

test('registerDoorCheck answers a non-string role rather than letting it reach a comparison', () => {
  for (const role of [42, true, ['owner'], { role: 'owner' }]) {
    const r = registerDoorCheck({ entityDomain: 'example.com', role });
    assert.equal(r.ok, false, `expected ${JSON.stringify(role)} to be refused`);
    assert.equal(r.status, 400);
    assert.equal(r.reason, 'role-type');
  }
});

test('registerDoorCheck never throws on a body that is not an object', () => {
  for (const body of [undefined, null, 'string', 42, []]) {
    assert.doesNotThrow(() => registerDoorCheck(body));
  }
  // No domain anywhere: the shared fieldCheck answers that, not this rule.
  assert.equal(registerDoorCheck(null).ok, true);
  assert.equal(registerDoorCheck(null).body.domain, undefined);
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

test('POST /auth/register is the hardened door', async (t) => {
  const mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const post = (route, body) => fetch(`${baseUrl}/auth/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  // The legacy body shape, verbatim: entityDomain, no alphaCode.
  const legacy = (over = {}) => ({
    name: 'Legacy Caller',
    email: 'legacy@example.com',
    password: 'longenough1',
    entityDomain: 'legacy.example.com',
    ...over,
  });

  await Code.create({ code: 'ALPHA-OPEN', type: 'alpha', active: true, maxUses: null });

  await t.test('no alpha code is a 400, and creates nothing', async () => {
    const r = await post('register', legacy());
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /alphaCode/);
    assert.equal(await User.countDocuments({ email: 'legacy@example.com' }), 0);
    assert.equal(await Entity.countDocuments({ domain: 'legacy.example.com' }), 0);
  });

  await t.test("role: 'superadmin' is refused, so nobody self-assigns global admin", async () => {
    const r = await post('register', legacy({
      email: 'climber@example.com',
      entityDomain: 'climber.example.com',
      role: 'superadmin',
      alphaCode: 'ALPHA-OPEN',
    }));
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /superadmin/);
    assert.equal(await User.countDocuments({ email: 'climber@example.com' }), 0);
    // Refused BEFORE the code was spent, not released afterwards.
    assert.equal((await Code.findOne({ code: 'ALPHA-OPEN' }).lean()).useCount, 0);
    // And no membership holding that string exists anywhere.
    assert.equal(await User.countDocuments({ 'memberships.roles': 'superadmin' }), 0);
  });

  await t.test('any other chosen role is a 400 naming the invite flow', async () => {
    const r = await post('register', legacy({
      email: 'agent@example.com',
      entityDomain: 'agent.example.com',
      role: 'agent',
      alphaCode: 'ALPHA-OPEN',
    }));
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /invite/i);
    assert.equal(await User.countDocuments({ email: 'agent@example.com' }), 0);
  });

  await t.test('a valid signup still works, and gets owner on the normalised domain', async () => {
    const r = await post('register', legacy({
      email: 'first@example.com',
      entityDomain: 'https://WWW.First.example.com/contact',
      alphaCode: 'ALPHA-OPEN',
    }));
    assert.equal(r.status, 201);
    const j = await r.json();
    assert.ok(j.accessToken && j.refreshToken, 'tokens are returned');

    const user = await User.findOne({ email: 'first@example.com' }).lean();
    assert.deepEqual(user.memberships.map((m) => ({ d: m.entityDomain, r: m.roles })), [
      { d: 'first.example.com', r: ['owner'] },
    ]);
    // Entity created too — handoff and quota alerts read ownerEmail off it.
    const entity = await Entity.findOne({ domain: 'first.example.com' }).lean();
    assert.ok(entity, 'Entity created');
    assert.equal(entity.ownerEmail, 'first@example.com');
    assert.equal((await Code.findOne({ code: 'ALPHA-OPEN' }).lean()).useCount, 1);
  });

  await t.test('an explicit role: owner is accepted, since it changes nothing', async () => {
    const r = await post('register', legacy({
      email: 'owner@example.com',
      entityDomain: 'owner.example.com',
      role: 'owner',
      alphaCode: 'ALPHA-OPEN',
    }));
    assert.equal(r.status, 201);
    const user = await User.findOne({ email: 'owner@example.com' }).lean();
    assert.deepEqual(user.memberships[0].roles, ['owner']);
  });

  await t.test('a domain somebody already holds is refused, and its ownerEmail survives', async () => {
    const before = await Entity.findOne({ domain: 'first.example.com' }).lean();

    const r = await post('register', legacy({
      email: 'thief@example.com',
      entityDomain: 'first.example.com',
      alphaCode: 'ALPHA-OPEN',
    }));
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /invite/i);

    assert.equal(await User.countDocuments({ email: 'thief@example.com' }), 0, 'no User created');
    const after = await Entity.findOne({ domain: 'first.example.com' }).lean();
    assert.equal(after.ownerEmail, before.ownerEmail, 'ownerEmail untouched');
    assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), 'not one field written');
  });

  await t.test('the same domain typed differently is refused through this door too', async () => {
    const r = await post('register', legacy({
      email: 'thief2@example.com',
      entityDomain: 'https://WWW.First.example.com:8080/menu?x=1',
      alphaCode: 'ALPHA-OPEN',
    }));
    assert.equal(r.status, 409);
    assert.equal(await User.countDocuments({ email: 'thief2@example.com' }), 0);
  });

  await t.test('a domain held only by a membership, with no Entity, is refused', async () => {
    await User.create({
      name: 'Orphan Owner',
      email: 'orphan@example.com',
      hashedPassword: 'x',
      memberships: [{ entityDomain: 'orphan.example.com', roles: ['owner'], permissions: [] }],
    });
    assert.equal(await Entity.countDocuments({ domain: 'orphan.example.com' }), 0);

    const r = await post('register', legacy({
      email: 'thief3@example.com',
      entityDomain: 'orphan.example.com',
      alphaCode: 'ALPHA-OPEN',
    }));
    assert.equal(r.status, 409);
    assert.equal(await User.countDocuments({ email: 'thief3@example.com' }), 0);
    assert.equal(await Entity.countDocuments({ domain: 'orphan.example.com' }), 0, 'no Entity upserted');
  });

  await t.test('a refused signup burns no alpha-code use', async () => {
    await Code.create({ code: 'ALPHA-ONE', type: 'alpha', active: true, maxUses: 1 });

    const r = await post('register', legacy({
      email: 'burn@example.com',
      entityDomain: 'first.example.com',
      alphaCode: 'ALPHA-ONE',
    }));
    assert.equal(r.status, 409);
    const released = await Code.findOne({ code: 'ALPHA-ONE' }).lean();
    assert.equal(released.useCount, 0, 'use released');
    assert.deepEqual(released.usedBy.map((u) => u.email), [], 'usedBy entry removed');
  });

  await t.test('a spent single-use code is refused here as well', async () => {
    const ok = await post('register', legacy({
      email: 'burn@example.com',
      entityDomain: 'burn.example.com',
      alphaCode: 'ALPHA-ONE',
    }));
    assert.equal(ok.status, 201);

    const late = await post('register', legacy({
      email: 'late@example.com',
      entityDomain: 'late.example.com',
      alphaCode: 'ALPHA-ONE',
    }));
    assert.equal(late.status, 403);
    assert.match((await late.json()).error, /already been used/i);
    assert.equal(await User.countDocuments({ email: 'late@example.com' }), 0);
  });

  await t.test('two /register calls racing for one unclaimed domain leave exactly one owner', async () => {
    const [a, b] = await Promise.all([
      post('register', legacy({ email: 'race-a@example.com', entityDomain: 'race.example.com', alphaCode: 'ALPHA-OPEN' })),
      post('register', legacy({ email: 'race-b@example.com', entityDomain: 'race.example.com', alphaCode: 'ALPHA-OPEN' })),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409], `expected one 201 and one 409, got ${statuses.join(',')}`);

    const owners = await User.find({ 'memberships.entityDomain': 'race.example.com' }).lean();
    assert.equal(owners.length, 1, 'exactly one account holds the domain');
    assert.equal(await Entity.countDocuments({ domain: 'race.example.com' }), 1);
  });

  await t.test('a domain claimed through /register is then unclaimable through /onboard', async () => {
    const r = await post('onboard', {
      name: 'Onboarder',
      email: 'cross@example.com',
      password: 'longenough1',
      alphaCode: 'ALPHA-OPEN',
      domain: 'first.example.com',
    });
    assert.equal(r.status, 409);
    assert.equal(await User.countDocuments({ email: 'cross@example.com' }), 0);
  });

  await t.test('neither signup door produces a superadmin, after every attempt above', async () => {
    // The end-to-end sweep. invite-role.test.js has one too, but every attempt
    // in that suite goes through the invite path, so it says nothing about the
    // doors in this file (LEO-127). Both of them are probed here — /register,
    // which took `role` off the body, and /onboard, which never did but lands
    // in the same `signup()` and writes the same membership.
    for (const route of ['register', 'onboard']) {
      const r = await post(route, {
        name: 'Climber',
        email: `sweep-${route}@example.com`,
        password: 'longenough1',
        alphaCode: 'ALPHA-OPEN',
        // Both field names, so neither door can be the one that reads the other.
        entityDomain: `sweep-${route}.example.com`,
        domain: `sweep-${route}.example.com`,
        role: 'superadmin',
      });
      // /onboard reads no `role` at all, so an extra field is ignored and the
      // signup succeeds; /register refuses it by name. Either way the point is
      // what landed in the database, asserted below.
      assert.ok([201, 403].includes(r.status), `${route} answered ${r.status}`);
    }

    const supers = await User.find({ 'memberships.roles': 'superadmin' }).lean();
    assert.deepEqual(
      supers.map((u) => u.email),
      [],
      'no account created through either signup door holds superadmin anywhere',
    );
    // And the accounts that DID get created hold exactly the one role signup
    // writes — nothing was carried over from the body.
    const onboarded = await User.findOne({ email: 'sweep-onboard@example.com' }).lean();
    assert.ok(onboarded, '/onboard still works with a stray role field present');
    assert.deepEqual(onboarded.memberships.map((m) => m.roles), [['owner']]);
  });

  await mongoose.disconnect();
  await mongod.stop();
  server.close();
});
