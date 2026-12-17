// backend/.env.example parity with the environment the code actually reads (LEO-171).
//
// Why this exists: email.js read RESEND_API_KEY and RESEND_FROM, neither of which
// was ever declared in backend/.env.example. An environment configured from that
// file — the only instruction this repo gives — therefore sent no handoff alert, no
// quota warning, no team invite, no password reset and no weekly digest, and nothing
// anywhere said so. The routine's own env-example gate missed it because it matches
// `process.env.X` literally, and RESEND_API_KEY is destructured:
//
//     const { RESEND_API_KEY } = process.env;            // services/email.js
//     const { TWILIO_ACCOUNT_SID, ... } = process.env;   // services/notifications.js
//
// The TWILIO_* three happen to be declared, so the same blind spot had simply not
// cost anything yet. This test reads BOTH forms, so the next undeclared variable
// fails here instead of waiting for someone to notice that no mail arrived.
//
// Scope: every .js under backend/src (the same scope as the mechanical gate).
// backend/index.js and backend/scripts/** are deliberately outside it.
//
// Run: `yarn test` (node --test), from backend/.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC_DIR = path.join(__dirname, '..', 'src');
const ENV_EXAMPLE = path.join(__dirname, '..', '.env.example');

// Injected by the platform or the process manager, never by a .env file, so their
// absence from .env.example is correct rather than an oversight.
//   RAILWAY_GIT_COMMIT_SHA / GIT_COMMIT_SHA — set by Railway's builder
//   PUPPETEER_EXECUTABLE_PATH — set by the nixpacks image (documented in
//     .env.example as a COMMENTED example, since a local dev must not inherit it)
//   NODE_ENV / PORT — set by the host
const PLATFORM_INJECTED = new Set([
  'RAILWAY_GIT_COMMIT_SHA',
  'GIT_COMMIT_SHA',
  'PUPPETEER_EXECUTABLE_PATH',
  'NODE_ENV',
  'PORT',
]);

// The one file that reads env through a computed key (`process.env[name]` inside
// puppeteerNav's envInt helper). A static scan cannot resolve those names, so they
// were checked by hand: PUPPETEER_NAV_TIMEOUT_MS, PUPPETEER_SETTLE_MS and
// PUPPETEER_MAX_CONCURRENCY are all declared. A NEW file reaching env dynamically
// trips the guard below, because this test would be blind to it.
const DYNAMIC_ACCESS_REVIEWED = new Set(['services/puppeteerNav.js']);

function jsFilesUnder(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFilesUnder(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out.sort();
}

// --- the two read forms -----------------------------------------------------

const DOTTED_RE = /process\.env\.([A-Z][A-Z0-9_]*)/g;
// `[^}]*` crosses newlines, so a multi-line destructure is caught too.
const DESTRUCTURE_RE = /\{([^{}]*)\}\s*=\s*process\.env/g;

// A comment that WRITES `process.env.FOO` is prose, not a read — email.js's own
// header explains the bug by quoting the pattern, and would otherwise report a
// variable named X. Deliberately conservative: only a `//` or `/*` that OPENS a
// line is treated as a comment, so this can never hide a real read behind a `//`
// inside a string (a URL, a regex) the way a greedy stripper would. A trailing
// `// ... process.env.FOO` comment would still be counted — a loud false positive
// beats a silent false negative, which is the failure this whole file exists for.
function stripLeadingComments(source) {
  const out = [];
  let inBlock = false;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false;
      continue;
    }
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// Exported so the extractor itself is tested below — a parser that quietly stopped
// seeing the destructured form would restore the exact blind spot this closes.
function envNamesIn(rawSource) {
  const source = stripLeadingComments(rawSource);
  const names = new Set();

  for (const m of source.matchAll(DOTTED_RE)) names.add(m[1]);

  for (const m of source.matchAll(DESTRUCTURE_RE)) {
    for (const raw of m[1].split(',')) {
      // Tolerate `A: alias`, `A = 'default'`, `...rest`, comments and whitespace.
      const key = raw.split(':')[0].split('=')[0].replace(/\/\/.*$/gm, '').trim();
      if (/^[A-Z][A-Z0-9_]*$/.test(key)) names.add(key);
    }
  }

  return names;
}

// An uncommented `NAME=` at the start of a line. A commented one does NOT count:
// PUPPETEER_EXECUTABLE_PATH is commented on purpose and rides the allowlist, so
// counting comments would let a variable be "documented" into a send that never
// happens.
function declaredNames(envExampleText) {
  const names = new Set();
  for (const line of envExampleText.split('\n')) {
    const m = /^([A-Z][A-Z0-9_]*)=/.exec(line);
    if (m) names.add(m[1]);
  }
  return names;
}

// --- the extractor, tested on its own ---------------------------------------

test('extractor reads the dotted form', () => {
  const names = envNamesIn("const a = process.env.FOO_BAR || 'x'; parseInt(process.env.BAZ, 10);");
  assert.deepEqual([...names].sort(), ['BAZ', 'FOO_BAR']);
});

test('extractor reads the destructured form — the blind spot that caused LEO-171', () => {
  const names = envNamesIn('const { RESEND_API_KEY } = process.env;');
  assert.deepEqual([...names], ['RESEND_API_KEY']);

  const many = envNamesIn('const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;');
  assert.deepEqual([...many].sort(), ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER']);

  const spread = envNamesIn('const {\n  ONE,\n  TWO = "d",\n  THREE: three,\n} = process.env;');
  assert.deepEqual([...spread].sort(), ['ONE', 'THREE', 'TWO']);
});

test('extractor ignores env names written inside comments', () => {
  // email.js's header quotes `process.env.X` while explaining LEO-171; counting it
  // reported an undeclared variable named X.
  assert.deepEqual([...envNamesIn('// the gate matches process.env.X literally')], []);
  assert.deepEqual([...envNamesIn('/*\n * const { RESEND_API_KEY } = process.env;\n */')], []);
  assert.deepEqual([...envNamesIn('  // commented out: process.env.OLD_NAME')], []);
  // ...but a real read on the line after a comment block still counts.
  assert.deepEqual(
    [...envNamesIn('// mentions process.env.PROSE\nconst k = process.env.REAL_ONE;')],
    ['REAL_ONE']
  );
  // A `//` inside a string must not swallow the rest of the line.
  assert.deepEqual(
    [...envNamesIn("const u = 'https://example.com' + process.env.SUFFIX_VAR;")],
    ['SUFFIX_VAR']
  );
});

test('extractor ignores non-env destructuring and lowercase properties', () => {
  assert.deepEqual([...envNamesIn('const { rows } = await db.query();')], []);
  assert.deepEqual([...envNamesIn('const { apiKey } = process.env;')], []);
});

test('declared-name parser counts only uncommented assignments', () => {
  const names = declaredNames('REAL=1\n# COMMENTED=2\n  INDENTED=3\nRESEND_FROM=\n');
  assert.deepEqual([...names].sort(), ['REAL', 'RESEND_FROM']);
});

// --- the parity assertion itself --------------------------------------------

test('every env var read under backend/src is declared in backend/.env.example', () => {
  const declared = declaredNames(fs.readFileSync(ENV_EXAMPLE, 'utf8'));
  const files = jsFilesUnder(SRC_DIR);
  assert.ok(files.length > 50, `expected to scan the whole of backend/src, found ${files.length} files`);

  const undeclared = new Map(); // NAME -> [relative file, ...]
  for (const file of files) {
    const rel = path.relative(SRC_DIR, file);
    for (const name of envNamesIn(fs.readFileSync(file, 'utf8'))) {
      if (declared.has(name) || PLATFORM_INJECTED.has(name)) continue;
      if (!undeclared.has(name)) undeclared.set(name, []);
      undeclared.get(name).push(rel);
    }
  }

  const report = [...undeclared.entries()]
    .map(([name, where]) => `  ${name}  (read in ${where.join(', ')})`)
    .join('\n');
  assert.equal(
    undeclared.size,
    0,
    `these env vars are read under backend/src but declared nowhere in backend/.env.example,\n` +
    `so an environment configured from that file reads them as undefined:\n${report}\n` +
    `Fix: add each to backend/.env.example, or, if the platform injects it, to PLATFORM_INJECTED here.`
  );
});

test('the two names that made email silent are declared', () => {
  // Pinned by name: these are the ones whose absence cost every notification the
  // backend sends, and a future tidy-up of .env.example must not drop them again.
  const declared = declaredNames(fs.readFileSync(ENV_EXAMPLE, 'utf8'));
  for (const name of ['RESEND_API_KEY', 'RESEND_FROM', 'EMAIL_LOG_LEVEL']) {
    assert.ok(declared.has(name), `backend/.env.example must declare ${name}`);
  }
});

test('the retired SMTP stack is gone from .env.example and unread by the code', () => {
  const text = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  const declared = declaredNames(text);
  for (const name of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']) {
    assert.ok(!declared.has(name), `${name} is read by no code under backend/src; it must not be documented`);
  }

  // The real assertion behind the one above: nothing reads them.
  const read = new Set();
  for (const file of jsFilesUnder(SRC_DIR)) {
    for (const name of envNamesIn(fs.readFileSync(file, 'utf8'))) {
      if (name.startsWith('SMTP_')) read.add(name);
    }
  }
  assert.deepEqual([...read], [], 'an SMTP_* variable came back into backend/src — re-document it if so');
});

test('no new file reads env through a computed key, where this scan is blind', () => {
  const offenders = jsFilesUnder(SRC_DIR)
    .filter((f) => /process\.env\s*\[/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(SRC_DIR, f).split(path.sep).join('/'))
    .filter((rel) => !DYNAMIC_ACCESS_REVIEWED.has(rel));

  assert.deepEqual(
    offenders,
    [],
    `these files read process.env[<computed>], which a static scan cannot resolve:\n` +
    `  ${offenders.join('\n  ')}\n` +
    `Resolve the names by hand, declare them in backend/.env.example, then add the file ` +
    `to DYNAMIC_ACCESS_REVIEWED in this test.`
  );
});
