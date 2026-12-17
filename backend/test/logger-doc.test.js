// The persisted half of a logger call (LEO-174).
//
// services/logger.js writes twice — console (which consoleBuf streams to the
// live /logs page) and Mongo (the history the same page loads on mount). The
// Log model declares level, source and message all `required: true`, so a
// document assembled from whatever an error happened to carry gets REFUSED by
// validation, and the old empty `.catch(() => {})` threw the rejection away:
// the entry appeared live and was permanently missing from the history.
//
// So the properties under test are:
//   (a) buildLogDoc is PURE and produces a document that passes the real
//       model's validation — asserted through `new Log(doc).validateSync()`,
//       which compiles the schema and needs no DB connection at all,
//   (b) level, source and domain reach the document untouched,
//   (c) meta is bounded, and an unserialisable meta becomes a note that NAMES
//       the offending field instead of killing the write,
//   (d) a refused write warns exactly once, through console and not through
//       logger itself, and does not re-enter Log.create.
//
// No mongoose connection, no mongodb-memory-server: the real model is required
// for its schema only, and Log.create is swapped for a stub in (d).

const test = require('node:test');
const assert = require('node:assert/strict');

const Log = require('../src/models/Log');
const logger = require('../src/services/logger');
const { buildLogDoc } = logger;

// undefined from validateSync() means "valid". Anything else is a
// ValidationError naming the paths that failed, which is what the production
// bug looked like from Mongo's side.
function validate(doc) {
  return new Log(doc).validateSync();
}

function assertValid(doc, label) {
  const err = validate(doc);
  assert.equal(err, undefined, `${label}: ${err && err.message}`);
}

test('a missing, empty or blank message still satisfies the required field', () => {
  for (const [label, message] of [
    ['absent', undefined],
    ['null', null],
    ['empty string', ''],
    ['whitespace only', '   \n\t '],
    ['new Error() with no text', new Error().message],
  ]) {
    const doc = buildLogDoc('error', 'chat', message, { stack: 'x' }, 'dosiedough.com');
    assert.equal(doc.message, '(no message)', `${label} must get the last-resort message`);
    assertValid(doc, label);
  }

  // The control: the old code path. Proof the cases above are about the empty
  // message and not about something else in the document.
  assert.notEqual(
    validate({ level: 'error', source: 'chat', message: '', meta: {}, domain: null }),
    undefined,
    'an un-normalised empty message must still fail the model — otherwise this test proves nothing',
  );
});

test('a non-string message is coerced, never dropped', () => {
  // A thrown non-Error reaches logger.error as whatever it was.
  const cases = [
    [42, '42'],
    [false, 'false'],
    [{ code: 'ECONNRESET' }, '{"code":"ECONNRESET"}'],
    [['a', 'b'], '["a","b"]'],
    [new Error('boom'), 'boom'],
  ];
  for (const [input, expected] of cases) {
    const doc = buildLogDoc('warn', 'scrape', input);
    assert.equal(doc.message, expected, `message for ${String(input)}`);
    assertValid(doc, `non-string ${String(input)}`);
  }

  // An object with no JSON representation of its own still produces a string.
  const doc = buildLogDoc('warn', 'scrape', { big: 1n });
  assert.equal(typeof doc.message, 'string');
  assert.ok(doc.message.length > 0);
  assertValid(doc, 'unserialisable object message');
});

test('a very long message is bounded', () => {
  const doc = buildLogDoc('error', 'chat', 'x'.repeat(60000));
  assert.ok(doc.message.length <= 2000 + 20, `message is ${doc.message.length} chars`);
  assert.ok(doc.message.includes('[truncated]'));
  assertValid(doc, 'very long message');
});

test('a cyclic meta becomes a note naming the offending field', () => {
  const cyclic = { domain: 'dosiedough.com', req: { url: '/chat' } };
  cyclic.req.self = cyclic;

  const doc = buildLogDoc('error', 'chat', 'boom', cyclic, 'dosiedough.com');
  assert.ok(doc.meta._note, 'meta must carry a note');
  assert.match(doc.meta._note, /req/, 'the note must name the offending field');
  assert.equal(JSON.stringify(doc.meta).length < 400, true, 'the note must be small');
  // The replacement is serialisable — the whole point of replacing it.
  assert.doesNotThrow(() => JSON.stringify(doc.meta));
  assertValid(doc, 'cyclic meta');

  // Pure: the caller's object is not mutated on the way through.
  assert.equal(cyclic.req.self, cyclic);
  assert.equal(cyclic.domain, 'dosiedough.com');
});

test('a meta far over the cap is truncated but keeps its field names and a preview', () => {
  const huge = { stack: 'at frame top\n' + 'y'.repeat(200000), attempt: 3 };
  const doc = buildLogDoc('error', 'chat', 'boom', huge, 'dosiedough.com');

  const serialised = JSON.stringify(doc.meta);
  assert.ok(serialised.length < 8000, `capped meta is ${serialised.length} chars`);
  assert.match(doc.meta._note, /cap/);
  assert.deepEqual(doc.meta._fields, ['stack', 'attempt'], 'field names survive the cap');
  assert.ok(doc.meta._preview.includes('at frame top'), 'the head of the stack survives');
  assertValid(doc, 'oversized meta');

  // A meta that fits is handed through as-is.
  const small = { stack: 'at frame top', attempt: 3 };
  assert.equal(buildLogDoc('error', 'chat', 'boom', small).meta, small);
});

test('level, source and domain pass through untouched', () => {
  for (const level of ['info', 'warn', 'error']) {
    const doc = buildLogDoc(level, 'notifications', 'sent', { to: 'owner' }, 'smoke.leo-ai.chat');
    assert.equal(doc.level, level);
    assert.equal(doc.source, 'notifications');
    assert.equal(doc.domain, 'smoke.leo-ai.chat');
    assertValid(doc, `level ${level}`);
  }

  // domain is optional, and an omitted one stays omitted rather than becoming
  // a string — the Logs page filters on it.
  const doc = buildLogDoc('info', 'auth', 'login');
  assert.equal(doc.domain, null);
  assertValid(doc, 'no domain');
});

test('a refused persisted write warns once, through console, and does not recurse', async () => {
  const origCreate = Log.create;
  const origWarn = console.warn;
  const origError = console.error;

  const warnings = [];
  let creates = 0;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  console.error = () => {};          // the level=error console leg, silenced
  Log.create = async () => { creates++; throw new Error('Log validation failed: message is required'); };

  try {
    await logger.error('chat', 'boom', { stack: 'at frame' }, 'dosiedough.com');
    // The rejection settles on a later tick; an UNHANDLED one fails this file.
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(creates, 1, 'the warning must not re-enter Log.create — that is the loop that would not terminate');
    const refusals = warnings.filter((w) => w.includes('[Logger]'));
    assert.equal(refusals.length, 1, `expected exactly one refusal warning, got ${warnings.length} console.warn calls`);
    assert.match(refusals[0], /chat/, 'the warning must name the source');
    assert.match(refusals[0], /message is required/, 'the warning must name the reason the write was refused');

    // In production console.warn is consoleBuf's patched one, which persists
    // through Log.insertMany (its own empty catch, no console call of its own)
    // and never through Log.create. So the chain above is the whole of it and
    // it terminates — `creates === 1` is that assertion.

    // off silences it; the drop is then invisible by choice, not by accident.
    warnings.length = 0;
    process.env.LOGGER_LOG_LEVEL = 'off';
    await logger.error('chat', 'boom again', {}, 'dosiedough.com');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(warnings.filter((w) => w.includes('[Logger]')).length, 0, 'off must emit nothing');
    assert.equal(creates, 2, 'the write is still attempted at the off tier');
  } finally {
    delete process.env.LOGGER_LOG_LEVEL;
    Log.create = origCreate;
    console.warn = origWarn;
    console.error = origError;
  }
});
