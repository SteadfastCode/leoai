// The domain claim at signup is an INSERT, not a read (LEO-155).
//
// LEO-108 closed the obvious hole — a signup naming a domain somebody already
// held got `owner` on it — with a pair of reads: `Entity.exists` plus
// `User.exists`. That is check-then-act, and the act was ~250ms of bcrypt(12)
// and a `User.create` away. Two signups naming the same unclaimed domain both
// passed the reads; the loser's `Entity` upsert then hit the unique index on
// `domain`, raising E11000 — a 500 — but only AFTER its User, holding
// `roles: ['owner']` for that domain, had been written and never deleted. The
// winner's entity was left with a second, loginable owner over its
// conversations, its settings and its billing page. The alpha-code consume in
// the same block was made atomic against exactly this class of race; the domain
// claim was not.
//
// Now the Entity insert IS the claim and it runs first, so a loser creates
// nothing, and a failure after the claim hands the domain back.
//
// Drives the REAL auth router over HTTP against in-memory MongoDB — the race is
// the whole point, so none of it can be tested against mocked rules — with the
// notifications service stubbed (auth.js pulls sendEmailRaw for the password
// reset flow; requiring the real one would drag in twilio/resend clients).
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

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');

const authRouter = require('../src/routes/auth');
const User = require('../src/models/User');
const Code = require('../src/models/Code');
const Entity = require('../src/models/Entity');

test('POST /auth/onboard domain claim under concurrency', async (t) => {
  const mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  // The claim leans on the unique index on Entity.domain, and the email race
  // below on the one on User.email. Mongoose builds both in the background
  // after the model is first used, so wait for them rather than racing the
  // index build itself — in production they have existed for months.
  await Entity.init();
  await User.init();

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

  const signup = (over = {}) => ({
    name: 'Signer',
    email: 'signer@example.com',
    password: 'longenough1',
    alphaCode: 'ALPHA-OPEN',
    domain: 'fresh.example.com',
    businessName: 'Fresh Biz',
    ...over,
  });

  await Code.create({ code: 'ALPHA-OPEN', type: 'alpha', active: true, maxUses: null });

  await t.test('four signups racing for one unclaimed domain leave exactly one owner', async () => {
    const domain = 'contested.example.com';
    const emails = ['r1@example.com', 'r2@example.com', 'r3@example.com', 'r4@example.com'];

    const results = await Promise.all(
      emails.map((email) => onboard(signup({ email, domain, businessName: `Biz ${email}` }))),
    );

    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409, 409, 409], `expected one 201 and three 409s, got ${statuses.join(',')}`);

    // The heart of it: one Entity, one account, and the account that holds
    // `owner` on the domain is the one the Entity says owns it.
    assert.equal(await Entity.countDocuments({ domain }), 1, 'one Entity for the domain');
    const owners = await User.find({ 'memberships.entityDomain': domain }).lean();
    assert.equal(owners.length, 1, `exactly one owner membership, found ${owners.length}`);
    assert.equal(await User.countDocuments({ email: { $in: emails } }), 1, 'exactly one account created');

    const entity = await Entity.findOne({ domain }).lean();
    assert.equal(entity.ownerEmail, owners[0].email, 'the Entity names the one account that owns it');
    assert.deepEqual(owners[0].memberships.map((m) => m.roles), [['owner']]);

    // The losers were refused BEFORE bcrypt, so their alpha-code uses came back.
    const code = await Code.findOne({ code: 'ALPHA-OPEN' }).lean();
    assert.equal(code.useCount, 1, 'three releases left one use spent');
    assert.deepEqual(code.usedBy.map((u) => u.email), [owners[0].email]);
  });

  await t.test('a losing signup does not write one field of the entity it lost', async () => {
    // $setOnInsert-only, timestamps off: a matched upsert must be a no-op, not
    // a bumped updatedAt on a document this caller has no business touching.
    await Entity.create({ domain: 'held.example.com', name: 'Curated Name', ownerEmail: 'real@example.com' });
    const before = await Entity.findOne({ domain: 'held.example.com' }).lean();

    const r = await onboard(signup({ email: 'loser@example.com', domain: 'held.example.com' }));
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /invite/i);

    const after = await Entity.findOne({ domain: 'held.example.com' }).lean();
    assert.deepEqual(after, before, 'the entity is byte-identical, updatedAt included');
    assert.equal(await User.countDocuments({ email: 'loser@example.com' }), 0, 'no User created');
  });

  await t.test('two signups racing on the same EMAIL leave no claimed-but-ownerless domain', async () => {
    // The rollback path with nothing stubbed: both pass the duplicate-email
    // read, both claim their own (different) domain, and the one that loses
    // User.create to the unique index on email must hand its domain back.
    const [a, b] = await Promise.all([
      onboard(signup({ email: 'twin@example.com', domain: 'twin-a.example.com' })),
      onboard(signup({ email: 'twin@example.com', domain: 'twin-b.example.com' })),
    ]);

    const statuses = [a.status, b.status].sort();
    assert.equal(statuses[0], 201, `expected one 201, got ${statuses.join(',')}`);
    // 500 when the two really interleaved, 409 if the first finished before the
    // second read the email. Either way the invariant below has to hold.
    assert.ok([409, 500].includes(statuses[1]), `expected the loser to be refused, got ${statuses.join(',')}`);

    assert.equal(await User.countDocuments({ email: 'twin@example.com' }), 1, 'one account');
    const entities = await Entity.find({ domain: { $in: ['twin-a.example.com', 'twin-b.example.com'] } }).lean();
    assert.equal(entities.length, 1, 'no entity left claimed by a signup that never completed');

    const owner = await User.findOne({ email: 'twin@example.com' }).lean();
    assert.deepEqual(
      owner.memberships.map((m) => m.entityDomain),
      [entities[0].domain],
      'the surviving entity is the one the surviving account owns',
    );
  });

  await t.test('a throw between User.create and the tokens hands back the domain AND the user', async () => {
    // The one failure the rollback exists for that no amount of racing can
    // produce on demand: everything succeeded, then `user.save()` of the
    // refresh token threw. User.create's own save runs with refreshTokens
    // still empty, so this patch fires only on the route's second save.
    const realSave = User.prototype.save;
    User.prototype.save = async function patchedSave(...args) {
      if (this.refreshTokens && this.refreshTokens.length) throw new Error('save failed after token push');
      return realSave.apply(this, args);
    };

    let status;
    try {
      const r = await onboard(signup({ email: 'halfway@example.com', domain: 'halfway.example.com' }));
      status = r.status;
    } finally {
      User.prototype.save = realSave;
    }

    assert.equal(status, 500);
    assert.equal(await Entity.countDocuments({ domain: 'halfway.example.com' }), 0, 'domain handed back');
    assert.equal(await User.countDocuments({ email: 'halfway@example.com' }), 0, 'no loginable owner left behind');
    assert.equal(
      await User.countDocuments({ 'memberships.entityDomain': 'halfway.example.com' }),
      0,
      'no membership left pointing at the released domain',
    );

    // ...and the domain is claimable afterwards, which is the point of handing
    // it back rather than leaving it held by an account that does not exist.
    const retry = await onboard(signup({ email: 'halfway@example.com', domain: 'halfway.example.com' }));
    assert.equal(retry.status, 201, 'the retry gets the domain');
  });

  await t.test('a throw inside User.create hands the domain back too', async () => {
    const realCreate = User.create;
    User.create = async function patchedCreate() { throw new Error('create failed'); };

    let status;
    try {
      const r = await onboard(signup({ email: 'nouser@example.com', domain: 'nouser.example.com' }));
      status = r.status;
    } finally {
      User.create = realCreate;
    }

    assert.equal(status, 500);
    assert.equal(await Entity.countDocuments({ domain: 'nouser.example.com' }), 0, 'domain handed back');
    assert.equal(await User.countDocuments({ email: 'nouser@example.com' }), 0);
  });

  await t.test('a dead heat on the unique index is a 409, not a 500', async () => {
    // The other way the claim can lose: both upserts decide to insert and the
    // unique index raises E11000. MongoDB serialises the two often enough that
    // the race above hits the matched path instead, so the duplicate-key branch
    // is driven directly — it must answer the same 409 and release the code,
    // never a 500 with a claim half taken.
    const realUpdate = Entity.findOneAndUpdate;
    Entity.findOneAndUpdate = async function patchedUpdate() {
      const err = new Error('E11000 duplicate key error collection: test.entities index: domain_1');
      err.code = 11000;
      throw err;
    };

    let r;
    try {
      r = await onboard(signup({ email: 'deadheat@example.com', domain: 'deadheat.example.com' }));
    } finally {
      Entity.findOneAndUpdate = realUpdate;
    }

    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /invite/i);
    assert.equal(await User.countDocuments({ email: 'deadheat@example.com' }), 0, 'no User created');
    const code = await Code.findOne({ code: 'ALPHA-OPEN' }).lean();
    assert.deepEqual(
      code.usedBy.filter((u) => u.email === 'deadheat@example.com'),
      [],
      'the code use was released, not burned on a 409',
    );
  });

  await t.test('the happy path is unchanged: Entity inserted with every optional field', async () => {
    // The claim moved and the update operator changed from $set to
    // $setOnInsert, so re-assert what onboard-entity.test.js asserts about the
    // document it produces — including the two schema defaults that Mongoose's
    // setDefaultsOnInsert, not this handler, is responsible for.
    const r = await onboard(signup({
      email: 'happy@example.com',
      domain: 'happy.example.com',
      businessName: 'Happy Biz',
      ownerPhone: '  +17175550123  ',
      quotaAlertChannels: ['carrier-pigeon', 'sms'],
    }));
    assert.equal(r.status, 201);
    const j = await r.json();
    assert.ok(j.accessToken && j.refreshToken);

    const entity = await Entity.findOne({ domain: 'happy.example.com' }).lean();
    assert.equal(entity.name, 'Happy Biz');
    assert.equal(entity.ownerEmail, 'happy@example.com');
    assert.equal(entity.ownerPhone, '+17175550123');
    assert.deepEqual(entity.quotaAlertChannels, ['sms']);
    assert.equal(entity.plan, 'free', 'schema default still applied on insert');
    assert.equal(entity.messageCount, 0);
    assert.ok(entity.createdAt instanceof Date, 'createdAt written by hand with timestamps off');
    assert.ok(entity.updatedAt instanceof Date);

    // The refresh token the second save stores is the one that came back.
    const user = await User.findOne({ email: 'happy@example.com' }).lean();
    assert.deepEqual(user.refreshTokens.map((tk) => tk.token), [j.refreshToken]);
  });

  await t.test('a signup with no businessName still inserts, name absent', async () => {
    // The upsert has never validated `name` (required: true in the schema, but
    // an upsert is a raw update), and switching to $setOnInsert must not start.
    const r = await onboard(signup({ email: 'noname@example.com', domain: 'noname.example.com', businessName: undefined }));
    assert.equal(r.status, 201);
    const entity = await Entity.findOne({ domain: 'noname.example.com' }).lean();
    assert.ok(entity, 'Entity created without a name');
    assert.equal(entity.name, undefined);
    assert.equal(entity.ownerPhone, '', 'schema default');
    assert.deepEqual(entity.quotaAlertChannels, ['email'], 'schema default');
  });

  await mongoose.disconnect();
  await mongod.stop();
  server.close();
});
