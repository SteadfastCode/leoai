const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

const crypto = require('crypto');
const User = require('../models/User');
const Code = require('../models/Code');
const Entity = require('../models/Entity');
const Invite = require('../models/Invite');
const { requireAuth, signAccessToken, signRefreshToken, JWT_SECRET, isSuperAdmin } = require('../middleware/auth');
const { ROLE_PRESETS } = require('../models/Permission');
const { sendEmailRaw } = require('../services/notifications');
const { hashResetToken } = require('../services/resetToken');
const { assertAssignableRole } = require('../services/team');
const {
  normalizeDomain,
  fieldCheck,
  claimCheck,
  describeCodeRefusal,
  codeConsumeFilter,
  CLAIMED,
  debug: onboardDebug,
} = require('../services/onboard');

const RP_NAME = 'LeoAI Dashboard';
const RP_ID = process.env.RP_ID || 'localhost';
const ORIGIN = process.env.DASHBOARD_ORIGIN || 'http://localhost:5173';

// ---------------------------------------------------------------------------
// Password auth
// ---------------------------------------------------------------------------

// POST /auth/register — create a new user account
// entityDomain is required unless role is 'superadmin'
router.post('/register', async (req, res) => {
  const { name, email, password, entityDomain, role } = req.body;
  const assignedRole = role || 'owner';
  const needsDomain = assignedRole !== 'superadmin';
  if (!name || !email || !password || (needsDomain && !entityDomain)) {
    return res.status(400).json({ error: 'name, email, password, and entityDomain are required' });
  }

  try {
    const existing = await User.findOne({ email });
    if (existing) return res.status(409).json({ error: 'Email already registered' });

    const hashedPassword = await bcrypt.hash(password, 12);
    const memberships = entityDomain
      ? [{ entityDomain, roles: [assignedRole], permissions: [] }]
      : [];

    const user = await User.create({
      name,
      email,
      hashedPassword,
      memberships,
    });

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);
    user.refreshTokens.push({ token: refreshToken, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    await user.save();

    res.status(201).json({ accessToken, refreshToken, user: safeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Release an alpha-code use taken by a signup that then failed, so a crashed or
// refused attempt does not burn a slot. `usedAt` identifies the entry this
// request pushed, leaving any earlier use of the same code by the same address
// alone (LEO-108).
async function releaseAlphaCode(codeId, email, usedAt) {
  try {
    await Code.updateOne(
      { _id: codeId },
      { $inc: { useCount: -1 }, $pull: { usedBy: { email, usedAt } } },
    );
    onboardDebug('light', `released code use ${codeId} (signup did not complete)`);
  } catch (err) {
    // Never mask the original failure with a bookkeeping one.
    console.error('[Onboard] failed to release alpha code use', err.message);
  }
}

// Undo the domain claim taken by a signup that then failed (LEO-155). Inserting
// the Entity IS the claim, and it is taken before the User exists, so anything
// that throws after it would otherwise leave the domain held by an account that
// was never finished — permanently unclaimable, since the claim check refuses
// every retry. Both documents belong to this request alone: the unique index on
// `Entity.domain` means the document under that domain is the one this request
// inserted, and `userId` is only ever the User it created for it. The User goes
// first — a loginable owner is the worse half to leave behind.
async function releaseDomainClaim(domain, userId) {
  try {
    if (userId) await User.deleteOne({ _id: userId });
    await Entity.deleteOne({ domain });
    onboardDebug('light', `released claim on ${domain} — source: signup did not complete (user=${userId || 'none'})`);
  } catch (err) {
    // Never mask the original failure with a bookkeeping one.
    console.error('[Onboard] failed to release domain claim', err.message);
  }
}

// POST /auth/onboard — alpha signup: spend the code, claim the domain, create
// user + entity membership, return tokens
router.post('/onboard', async (req, res) => {
  const { name, email, password, alphaCode, domain, businessName, ownerPhone, quotaAlertChannels } = req.body;

  // Presence AND type, before anything derives a value from any of them. A
  // truthiness check alone let `{"email": 42}` reach `email.trim()` in this
  // handler's synchronous prelude, and a TypeError there is an unhandled
  // rejection that kills the process rather than a 400 (LEO-154).
  const fields = fieldCheck(req.body);
  if (!fields.ok) {
    onboardDebug('verbose', `rejected signup body (reason=${fields.reason})`);
    return res.status(fields.status).json({ error: fields.error });
  }

  // The domain is the entity's identity — `entityDomain` strings are compared
  // verbatim everywhere — so normalise before anything reads or writes it, or
  // `www.taken.com` claims `taken.com` past the check below (LEO-108).
  const claimDomain = normalizeDomain(domain);
  if (!claimDomain) {
    return res.status(400).json({ error: 'domain must be a website domain, e.g. example.com' });
  }

  const usedAt = new Date();
  // Out here only because the catch needs it to release the code use, but
  // assigned as the try's FIRST statement: nothing that could throw runs
  // before the handler is inside something that can answer 500 (LEO-154).
  let signupEmail = '';
  let consumed = null;
  // The two documents a failure after the domain claim has to hand back
  // (LEO-155): the Entity this request inserted, and the User it created for it.
  let claimed = false;
  let createdUserId = null;

  try {
    signupEmail = email.trim();
    const codeValue = alphaCode.trim();

    // Spend the alpha code FIRST, in one conditional update. The cap used to be
    // read here and written after the user, the entity and the tokens: two
    // signups in the same tick both passed a `maxUses: 1` check, and a throw in
    // between consumed no use at all. No match now means no slot (LEO-108).
    consumed = await Code.findOneAndUpdate(
      codeConsumeFilter(codeValue, usedAt),
      { $inc: { useCount: 1 }, $push: { usedBy: { email: signupEmail, usedAt } } },
      { new: true },
    );
    if (!consumed) {
      const refusal = describeCodeRefusal(await Code.findOne({ code: codeValue, type: 'alpha' }).lean(), usedAt);
      onboardDebug('light', `refused ${claimDomain}: alpha code (reason=${refusal.reason})`);
      return res.status(refusal.status).json({ error: refusal.error });
    }
    onboardDebug('normal', `alpha code consumed for ${claimDomain} (useCount=${consumed.useCount})`);

    // A first, CHEAP refusal: a domain somebody already holds is turned away
    // with a message naming the invite flow, before the ~250ms of bcrypt below,
    // and this is the only check that can see a domain held by a membership
    // whose Entity document is gone. It is a pair of reads, so it is not the
    // claim — two signups naming the same unclaimed domain both pass it. The
    // claim is the Entity insert further down (LEO-155).
    const claim = claimCheck({
      entityExists: !!(await Entity.exists({ domain: claimDomain })),
      memberExists: !!(await User.exists({ 'memberships.entityDomain': claimDomain })),
    });
    if (!claim.ok) {
      await releaseAlphaCode(consumed._id, signupEmail, usedAt);
      onboardDebug('light', `refused ${claimDomain}: already claimed (reason=${claim.reason})`);
      return res.status(claim.status).json({ error: claim.error });
    }

    const existing = await User.findOne({ email: signupEmail });
    if (existing) {
      await releaseAlphaCode(consumed._id, signupEmail, usedAt);
      onboardDebug('light', `refused ${claimDomain}: email already registered`);
      return res.status(409).json({ error: 'Email already registered' });
    }

    // Create the Entity NOW, not after the first scrape succeeds (LEO-022):
    // handoff SMS/email and quota warnings read ownerEmail/ownerPhone off the
    // Entity, and a failed first crawl must not leave the account with no
    // Entity at all. The scrape's own upsert later only sets name/timezone/
    // lastScrapedAt, so nothing here gets clobbered.
    //
    // This insert is also the CLAIM, which is why it runs BEFORE the ~250ms of
    // bcrypt and the User.create instead of after them (LEO-155). The reads
    // above cannot claim anything: two signups naming the same unclaimed domain
    // both passed them, and the loser's upsert then hit the unique index on
    // `domain` — a 500 raised only after it had already created a User holding
    // `roles: ['owner']` for the winner's domain. That User was never deleted,
    // so the winner's entity — its conversations, settings and billing — had a
    // second, loginable owner. Insert-first costs the loser nothing but a 409.
    //
    // `$setOnInsert` ONLY, with the timestamps written by hand so Mongoose adds
    // no `$set: { updatedAt }` of its own: whichever way the loser loses — its
    // upsert matching the winner's document, or a dead heat raising E11000 on
    // the unique index — it must not write one field of an entity it does not
    // own. Nothing else about the inserted document changes.
    const phone = typeof ownerPhone === 'string' ? ownerPhone.trim() : '';
    const channels = Array.isArray(quotaAlertChannels)
      ? quotaAlertChannels.filter((c) => c === 'email' || c === 'sms')
      : null;
    const insert = {
      ownerEmail: signupEmail,
      createdAt: usedAt,
      updatedAt: usedAt,
      ...(phone && { ownerPhone: phone }),
      ...(channels && channels.length && { quotaAlertChannels: channels }),
    };
    if (typeof businessName === 'string' && businessName.trim()) {
      insert.name = businessName.trim();
    }

    let claimReason = '';
    try {
      const held = await Entity.findOneAndUpdate(
        { domain: claimDomain },
        { $setOnInsert: insert },
        { upsert: true, new: false, timestamps: false },
      );
      // A null pre-image is the insert — this request is the one that took it.
      claimed = !held;
      if (held) claimReason = 'claim-matched (an Entity for the domain appeared between the read above and this insert)';
    } catch (err) {
      if (err?.code !== 11000) throw err;
      // Both upserts decided to insert; the unique index let exactly one land.
      claimReason = 'claim-duplicate-key (a concurrent signup inserted the same domain in the same tick)';
    }
    if (!claimed) {
      await releaseAlphaCode(consumed._id, signupEmail, usedAt);
      onboardDebug('light', `refused ${claimDomain} — reason: ${claimReason}`);
      return res.status(409).json({ error: CLAIMED });
    }
    onboardDebug('normal', `claimed ${claimDomain} for ${signupEmail} (Entity inserted)`);

    const hashedPassword = await bcrypt.hash(password, 12);
    const user = await User.create({
      name,
      email: signupEmail,
      hashedPassword,
      memberships: [{ entityDomain: claimDomain, roles: ['owner'], permissions: [] }],
    });
    // From here on a throw has to hand the domain back, not just the code use.
    createdUserId = user._id;

    const accessToken  = signAccessToken(user);
    const refreshToken = signRefreshToken(user);
    user.refreshTokens.push({ token: refreshToken, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    await user.save();

    onboardDebug('normal', `signup accepted: ${JSON.stringify(domain)} -> ${claimDomain}`);
    res.status(201).json({ accessToken, refreshToken, user: safeUser(user) });
  } catch (err) {
    if (claimed) await releaseDomainClaim(claimDomain, createdUserId);
    if (consumed) await releaseAlphaCode(consumed._id, signupEmail, usedAt);
    res.status(500).json({ error: err.message });
  }
});

// POST /auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });

  try {
    const user = await User.findOne({ email });
    if (!user || !user.hashedPassword) return res.status(401).json({ error: 'Invalid credentials' });

    const valid = await bcrypt.compare(password, user.hashedPassword);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);

    // Prune expired refresh tokens and add new one
    user.refreshTokens = user.refreshTokens.filter((t) => t.expiresAt > new Date());
    user.refreshTokens.push({ token: refreshToken, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    await user.save();

    res.json({ accessToken, refreshToken, user: safeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /auth/refresh — exchange refresh token for new access token
router.post('/refresh', async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return res.status(400).json({ error: 'refreshToken required' });

  try {
    const payload = jwt.verify(refreshToken, JWT_SECRET);
    if (payload.type !== 'refresh') return res.status(401).json({ error: 'Invalid token type' });

    const user = await User.findById(payload.sub);
    if (!user) return res.status(401).json({ error: 'User not found' });

    const stored = user.refreshTokens.find((t) => t.token === refreshToken && t.expiresAt > new Date());
    if (!stored) return res.status(401).json({ error: 'Refresh token invalid or expired' });

    const accessToken = signAccessToken(user);
    res.json({ accessToken });
  } catch {
    res.status(401).json({ error: 'Invalid refresh token' });
  }
});

// POST /auth/logout — revoke refresh token
router.post('/logout', requireAuth(), async (req, res) => {
  const { refreshToken } = req.body;
  try {
    const user = await User.findById(req.user._id);
    user.refreshTokens = user.refreshTokens.filter((t) => t.token !== refreshToken);
    await user.save();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /auth/me
router.get('/me', requireAuth(), (req, res) => {
  const out = safeUser(req.user);
  out.isSuperAdmin = isSuperAdmin(req.user);
  // Per-domain resolved permission arrays so the dashboard never re-implements
  // role→permission mapping. Guarded: an X-API-Key principal is a plain object,
  // not a User doc, and has no resolvePermissions method.
  out.resolvedPermissions = {};
  if (typeof req.user.resolvePermissions === 'function') {
    for (const m of req.user.memberships || []) {
      out.resolvedPermissions[m.entityDomain] = [
        ...req.user.resolvePermissions(m.entityDomain, ROLE_PRESETS),
      ];
    }
  }
  res.json(out);
});

// ---------------------------------------------------------------------------
// Passkey auth (WebAuthn / SimpleWebAuthn)
// ---------------------------------------------------------------------------

// GET /auth/passkey/register-options — start passkey registration ceremony
router.get('/passkey/register-options', requireAuth(), async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: RP_ID,
      userID: Buffer.from(user._id.toString()),
      userName: user.email,
      userDisplayName: user.name,
      attestationType: 'none',
      excludeCredentials: user.passkeys.map((p) => ({
        id: p.credentialID,
        transports: p.transports,
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
    });

    user.currentChallenge = options.challenge;
    await user.save();
    res.json(options);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /auth/passkey/register-verify — complete passkey registration
router.post('/passkey/register-verify', requireAuth(), async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    const { body, passkeyName } = req.body;

    const verification = await verifyRegistrationResponse({
      response: body,
      expectedChallenge: user.currentChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
    });

    if (!verification.verified) return res.status(400).json({ error: 'Passkey verification failed' });

    const { registrationInfo } = verification;
    const { credential, credentialDeviceType, credentialBackedUp } = registrationInfo;
    user.passkeys.push({
      credentialID: credential.id,
      credentialPublicKey: Buffer.from(credential.publicKey),
      counter: credential.counter,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      transports: body.response.transports || [],
      name: passkeyName || 'Passkey',
    });
    user.currentChallenge = null;
    await user.save();

    res.json({ ok: true, passkeys: user.passkeys.map((p) => ({ credentialID: p.credentialID, name: p.name })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /auth/passkey/login-options — discoverable credential flow (no email needed)
router.get('/passkey/login-options', async (req, res) => {
  try {
    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      userVerification: 'preferred',
      allowCredentials: [], // let the OS/browser present available passkeys
    });

    // Store challenge in a short-lived signed token so we can verify it
    // without a server-side session. Embed it in the response.
    const challengeToken = jwt.sign({ challenge: options.challenge }, JWT_SECRET, { expiresIn: '5m' });
    res.json({ ...options, challengeToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /auth/passkey/login-verify
router.post('/passkey/login-verify', async (req, res) => {
  try {
    const { body, challengeToken } = req.body;

    // Recover challenge from signed token (stateless — no session or per-user storage needed)
    let expectedChallenge;
    try {
      const payload = jwt.verify(challengeToken, JWT_SECRET);
      expectedChallenge = payload.challenge;
    } catch {
      return res.status(400).json({ error: 'Challenge expired or invalid — try again' });
    }

    // Identify user from userHandle (set to user._id during registration)
    if (!body.response?.userHandle) return res.status(401).json({ error: 'No user handle in response' });
    const userId = Buffer.from(body.response.userHandle, 'base64url').toString('utf8');
    const user = await User.findById(userId);
    if (!user) return res.status(401).json({ error: 'User not found' });

    const passkey = user.passkeys.find((p) => p.credentialID === body.id);
    if (!passkey) return res.status(401).json({ error: 'Passkey not found' });

    const verification = await verifyAuthenticationResponse({
      response: body,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: {
        id: passkey.credentialID,
        publicKey: Buffer.from(passkey.credentialPublicKey),
        counter: passkey.counter,
        transports: passkey.transports,
      },
    });

    if (!verification.verified) return res.status(401).json({ error: 'Passkey verification failed' });

    passkey.counter = verification.authenticationInfo.newCounter;
    user.currentChallenge = null;

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);
    user.refreshTokens = user.refreshTokens.filter((t) => t.expiresAt > new Date());
    user.refreshTokens.push({ token: refreshToken, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    await user.save();

    res.json({ accessToken, refreshToken, user: safeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /auth/passkey/:credentialId — rename a passkey
router.patch('/passkey/:credentialId', requireAuth(), async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    const passkey = user.passkeys.find((p) => p.credentialID === req.params.credentialId);
    if (!passkey) return res.status(404).json({ error: 'Passkey not found' });
    const name = req.body.name?.trim();
    if (!name) return res.status(400).json({ error: 'Name is required' });
    passkey.name = name;
    await user.save();
    res.json({ ok: true, passkeys: user.passkeys.map((p) => ({ credentialID: p.credentialID, name: p.name })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /auth/passkey/:credentialId — remove a registered passkey
router.delete('/passkey/:credentialId', requireAuth(), async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    const before = user.passkeys.length;
    user.passkeys = user.passkeys.filter((p) => p.credentialID !== req.params.credentialId);
    if (user.passkeys.length === before) return res.status(404).json({ error: 'Passkey not found' });
    await user.save();
    res.json({ ok: true, passkeys: user.passkeys.map((p) => ({ credentialID: p.credentialID, name: p.name })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Password reset
// ---------------------------------------------------------------------------

// POST /auth/forgot-password — send reset link if email exists
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });

  try {
    const user = await User.findOne({ email });
    // Always respond 200 to avoid leaking whether email is registered
    if (!user || !user.hashedPassword) return res.json({ ok: true });

    // Only the digest is stored; the raw token exists in the email and nowhere else (LEO-098)
    const token = crypto.randomBytes(32).toString('hex');
    user.passwordResetToken = hashResetToken(token);
    user.passwordResetExpiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await user.save();

    const dashboardOrigin = process.env.DASHBOARD_ORIGIN || 'http://localhost:5173';
    const resetUrl = `${dashboardOrigin}/#/reset-password?token=${token}`;

    await sendEmailRaw(
      user.email,
      'Reset your LeoAI password',
      `Hi ${user.name},\n\nClick the link below to reset your password. This link expires in 1 hour.\n\n${resetUrl}\n\nIf you didn't request this, you can ignore this email.`
    );

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /auth/reset-password — set new password using token
router.post('/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'token and password are required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const tokenHash = hashResetToken(token);
  if (!tokenHash) return res.status(400).json({ error: 'Reset link is invalid or has expired' });

  try {
    const user = await User.findOne({
      passwordResetToken: tokenHash,
      passwordResetExpiresAt: { $gt: new Date() },
    });
    if (!user) return res.status(400).json({ error: 'Reset link is invalid or has expired' });

    user.hashedPassword = await bcrypt.hash(password, 12);
    user.passwordResetToken = undefined;
    user.passwordResetExpiresAt = undefined;
    // Invalidate all existing refresh tokens on password reset
    user.refreshTokens = [];
    await user.save();

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Invite acceptance (public)
// ---------------------------------------------------------------------------

// GET /auth/invite/:token — validate token, return invite details
router.get('/invite/:token', async (req, res) => {
  try {
    const invite = await Invite.findOne({
      token: req.params.token,
      acceptedAt: null,
      expiresAt: { $gt: new Date() },
    });
    if (!invite) return res.status(404).json({ error: 'Invite not found or expired' });

    const Entity = require('../models/Entity');
    const entity = await Entity.findOne({ domain: invite.domain });
    const existingUser = await User.findOne({ email: invite.email });

    res.json({
      email: invite.email,
      role: invite.role,
      domain: invite.domain,
      entityName: entity?.name || invite.domain,
      needsAccount: !existingUser,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /auth/invite/:token/accept — accept invite
// New users: provide name + password. Existing users: membership is added automatically.
router.post('/invite/:token/accept', async (req, res) => {
  try {
    const invite = await Invite.findOne({
      token: req.params.token,
      acceptedAt: null,
      expiresAt: { $gt: new Date() },
    });
    if (!invite) return res.status(404).json({ error: 'Invite not found or expired' });

    // Second line of defence (LEO-106). The invite route refuses an
    // unassignable role now, but a row written before that shipped — or one
    // dropped straight into Mongo — must not be honoured either: this is the
    // request that turns a role string into a membership, and `superadmin` in
    // any membership for any domain makes isSuperAdmin() true everywhere.
    // Refuse without touching the invite or the user, so nothing is half-done.
    const roleCheck = assertAssignableRole(invite.role, `invite accept ${invite.domain}`);
    if (!roleCheck.ok) return res.status(403).json({ error: roleCheck.error });

    let user = await User.findOne({ email: invite.email });

    if (user) {
      // Existing user — just add membership if not already present
      const alreadyMember = user.memberships.some((m) => m.entityDomain === invite.domain);
      if (!alreadyMember) {
        user.memberships.push({ entityDomain: invite.domain, roles: [roleCheck.role], permissions: [] });
        await user.save();
      }
    } else {
      // New user — name and password required
      const { name, password } = req.body;
      if (!name || !password) return res.status(400).json({ error: 'name and password are required' });
      if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

      user = await User.create({
        name,
        email: invite.email,
        hashedPassword: await bcrypt.hash(password, 12),
        memberships: [{ entityDomain: invite.domain, roles: [roleCheck.role], permissions: [] }],
      });
    }

    invite.acceptedAt = new Date();
    await invite.save();

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);
    user.refreshTokens = user.refreshTokens.filter((t) => t.expiresAt > new Date());
    user.refreshTokens.push({ token: refreshToken, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    await user.save();

    res.json({ accessToken, refreshToken, user: safeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function safeUser(user) {
  return {
    _id: user._id,
    name: user.name,
    email: user.email,
    memberships: user.memberships || [],
    showNameInReplies: user.showNameInReplies,
    hasPassword: !!user.hashedPassword,
    passkeys: (user.passkeys || []).map((p) => ({ credentialID: p.credentialID, name: p.name })),
  };
}

module.exports = router;
