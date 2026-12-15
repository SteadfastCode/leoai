/*
 * widget/smoke.mjs — load-and-render smoke test for chatbot.js (LEO-003)
 *
 * Boots happy-dom, stubs fetch/localStorage/WebSocket/document.currentScript,
 * imports chatbot.js for its side effects (it is one IIFE, not a module), then
 * asserts:
 *   1. the chat bubble is rendered into document.body
 *   2. window.LEO_BACKEND_URL is honoured (stylesheet href + every fetch URL)
 *   3. a stubbed 200 from POST /chat renders an assistant message bubble
 *   4. LEO-036: a /chat that rejects twice then resolves succeeds via retry
 *   5. LEO-036: a /chat that always rejects renders the warm failure bubble
 *      and puts the visitor's typed message back into the input
 *   6. LEO-093: a refused /chat/forget keeps the session token and transcript,
 *      so the retry it invites still reaches the server's copy
 *   7. LEO-069: no template interpolation can inject markup into the customer's
 *      page — not through a quote-bearing link URL, not through a quick-reply
 *      option label, not through the entity name on the minimised panel chip
 *   8. LEO-053: the accessibility contract — live region, bubble
 *      aria-expanded tracking drawer.hidden, Escape closing the drawer and
 *      returning focus to the bubble, and quick-reply pills carrying their
 *      hotkey in an accessible name without Escape firing the hotkey path
 *  8b. LEO-112: the drawer is role="dialog" but NOT aria-modal — it is a
 *      non-modal panel on a live host page and there is no focus trap, so
 *      the attribute would hide that page from assistive tech
 *   9. LEO-111: closing the drawer disarms the document-level quick-reply
 *      hotkey handler, so a `y`/`n`/`1`-`4` typed into the host page's own
 *      fields is neither swallowed nor posted to /chat — while the pills
 *      themselves survive the close, ready for when the visitor reopens
 *  9b. LEO-123: the open drawer is a floating panel over a live host page, so
 *      it does not own those keys either when they are typed into the host
 *      page's own <input> or contenteditable — nor Enter there while a choice
 *      is pending under 'select' behaviour. Aimed anywhere else, they still work
 *  11. LEO-113: the screen-reader live region is #leo-announcer and is scoped
 *      to messages that newly ARRIVED — restoring a transcript announces none
 *      of it, the "…" typing bubble and the visitor's own message are never
 *      announced, markdown is spoken as prose, and an identical consecutive
 *      reply is still announced. Asserted off a MutationObserver on the region,
 *      because what matters is the sequence a screen reader would read out.
 * 11f. LEO-122: a rendered reply is a tree of block elements and textContent
 *      joins them with nothing, so bullets were announced as one run-together
 *      word ("ryesourdough") and paragraphs as "...9-5.Anything else?". Each
 *      block is now its own spoken segment.
 *
 * Usage:
 *   node smoke.mjs              # test ./chatbot.js
 *   node smoke.mjs <path.js>    # test an alternate copy (used to prove the
 *                               # suite goes red on a broken script)
 *
 * Exits 0 on success, 1 on any assertion failure or load error.
 */
import { Window } from 'happy-dom';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BACKEND = 'http://leo-smoke.invalid:4321';
const DOMAIN = 'smoke.widget.test';
const STUB_REPLY = 'Hi from the stubbed backend!';

const failures = [];
function check(cond, label) {
  if (cond) {
    console.log(`  ok    ${label}`);
  } else {
    failures.push(label);
    console.error(`  FAIL  ${label}`);
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

try {
  const win = new Window({
    url: `https://${DOMAIN}/`,
    settings: {
      disableJavaScriptFileLoading: true, // socket.io <script> injection must not hit the network
      disableCSSFileLoading: true,
    },
  });
  const doc = win.document;

  // --- fetch stub: every backend call resolves 200 with canned JSON ---
  // chatHandler, when set, overrides the POST /chat response (LEO-036 scenarios).
  const fetchCalls = [];
  let chatHandler = null;
  let forgetHandler = null; // overrides POST /chat/forget (LEO-093 scenario)
  let historyHandler = null; // overrides GET /chat/history (LEO-069 entity-name scenario)
  const json = (obj) => ({ ok: true, status: 200, json: async () => obj });
  const stubFetch = async (url, opts = {}) => {
    const u = String(url);
    fetchCalls.push({ url: u, method: opts.method || 'GET', body: opts.body || null });
    if (u.includes('/chat/entity-name')) return json({ name: 'Smoke Test Shop' });
    if (u.includes('/chat/history')) return historyHandler ? historyHandler() : json({ messages: [], hasMore: false, entityConfig: { linksOpenInNewTab: true } });
    if (u.includes('/chat/forget')) return forgetHandler ? forgetHandler() : json({ deleted: 1, forgotten: true });
    if (u.includes('/health')) return json({ status: 'ok' });
    if (u.endsWith('/chat')) return chatHandler ? chatHandler() : json({ reply: STUB_REPLY });
    return json({});
  };

  // --- wire the globals chatbot.js reads as bare identifiers ---
  const def = (obj, key, value) => Object.defineProperty(obj, key, { value, writable: true, configurable: true });
  def(globalThis, 'window', win);
  def(globalThis, 'document', doc);
  def(globalThis, 'localStorage', win.localStorage);
  def(globalThis, 'fetch', stubFetch);
  win.fetch = stubFetch;
  const StubWebSocket = class { addEventListener() {} send() {} close() {} };
  def(globalThis, 'WebSocket', StubWebSocket);
  win.WebSocket = StubWebSocket;

  win.LEO_BACKEND_URL = BACKEND;
  win.LEO_CHAT_RETRY_BASE_MS = 1; // keep LEO-036 backoff waits out of the test's wall clock

  // currentScript carries data-domain in a real embed; null under import()
  const scriptEl = doc.createElement('script');
  scriptEl.setAttribute('data-domain', DOMAIN);
  def(doc, 'currentScript', scriptEl);

  // pre-consent so opening the drawer goes straight to chat
  win.localStorage.setItem(`leo_consent_${DOMAIN}`, 'true');

  // --- import the widget (side effects only) ---
  const target = process.argv[2]
    ? pathToFileURL(path.resolve(process.argv[2])).href
    : new URL('./chatbot.js', import.meta.url).href;
  await import(target);
  await flush();

  // 1. bubble rendered
  const bubble = doc.getElementById('leo-bubble');
  check(!!bubble && doc.body.contains(bubble), 'chat bubble exists in document.body');

  // 2a. stylesheet injected from LEO_BACKEND_URL
  const cssLink = doc.querySelector('link[rel="stylesheet"]');
  check(!!cssLink && String(cssLink.href).startsWith(BACKEND), 'stylesheet href uses window.LEO_BACKEND_URL');

  // 2c. LEO-053: the attributes a screen reader needs are present from boot,
  //     before any interaction, and the closed bubble reports itself collapsed.
  const messagesPane = doc.getElementById('leo-messages');
  const drawerAtBoot = doc.getElementById('leo-drawer');
  // LEO-113: the transcript pane must NOT be the live region. It is what
  // loadHistory bulk-inserts a restored transcript into and what setLoading
  // appends the typing bubble to, so marking it live queued the whole transcript
  // on open and announced a bare ellipsis on every send. role="log" is checked
  // too: it carries an implicit aria-live and would reintroduce the same bug.
  check(messagesPane?.hasAttribute('aria-live') === false,
    'message list carries no aria-live of its own');
  check(messagesPane?.getAttribute('role') !== 'log',
    'message list is not role="log" either (that implies a live region)');
  const announcer = doc.getElementById('leo-announcer');
  check(!!announcer && announcer.getAttribute('aria-live') === 'polite',
    'a dedicated #leo-announcer live region exists at aria-live="polite"');
  check(announcer?.getAttribute('aria-atomic') === 'true',
    'the live region is aria-atomic so a reply is read as one unit');
  check(!!announcer && drawerAtBoot?.contains(announcer),
    'the live region sits inside the drawer, so a closed widget stays silent');

  // Every announcement, in order: a screen reader reads each added text node, so
  // the records ARE the sequence it would speak.
  const announcements = [];
  if (announcer) {
    new win.MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes || []) {
          const t = String(n.textContent || '').trim();
          if (t) announcements.push(t);
        }
      }
    }).observe(announcer, { childList: true, characterData: true, subtree: true });
  }
  check(drawerAtBoot?.getAttribute('role') === 'dialog',
    'drawer is marked role="dialog"');
  // LEO-112: aria-modal makes assistive tech treat the host page as inert. The
  // widget has no focus trap and the page behind it stays interactive, so the
  // attribute must stay off until one exists.
  check(drawerAtBoot?.hasAttribute('aria-modal') === false,
    'drawer carries no aria-modal (non-modal panel, no focus trap)');
  check(drawerAtBoot?.hidden === true && bubble?.getAttribute('aria-expanded') === 'false',
    'bubble reports aria-expanded="false" while the drawer is hidden');

  // open the drawer (consent already granted -> loads history, greets)
  bubble.click();
  await flush();
  await flush();
  const drawer = doc.getElementById('leo-drawer');
  check(!!drawer && !drawer.hidden, 'drawer opens on bubble click');
  check(bubble.getAttribute('aria-expanded') === 'true',
    'bubble flips to aria-expanded="true" when the drawer opens');

  // 3. type a message, click send, stubbed 200 from /chat renders an assistant bubble
  doc.getElementById('leo-input').value = 'Hello Leo';
  doc.getElementById('leo-send').click();
  await flush();
  await flush();
  await flush();

  const assistantMsgs = [...doc.querySelectorAll('.leo-msg--assistant')];
  check(
    assistantMsgs.some((el) => el.textContent.includes(STUB_REPLY)),
    'stubbed 200 from /chat renders an assistant bubble'
  );

  const chatCall = fetchCalls.find((c) => c.method === 'POST' && c.url.endsWith('/chat'));
  check(!!chatCall, 'POST /chat was called');
  check(
    !!chatCall && JSON.parse(chatCall.body).domain === DOMAIN,
    'POST /chat body carries the data-domain from currentScript'
  );

  // 4. LEO-036: reject twice, then resolve — the bounded retry recovers
  const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  const RECOVERED_REPLY = 'Recovered after two failures!';
  let failuresLeft = 2;
  let retryChatCalls = 0;
  chatHandler = () => {
    retryChatCalls++;
    if (failuresLeft > 0) { failuresLeft--; return Promise.reject(new Error('stub network failure')); }
    return Promise.resolve(json({ reply: RECOVERED_REPLY }));
  };
  doc.getElementById('leo-input').value = 'Are you there?';
  doc.getElementById('leo-send').click();
  await settle();
  check(retryChatCalls === 3, `retry scenario: /chat attempted 3 times (got ${retryChatCalls})`);
  check(
    [...doc.querySelectorAll('.leo-msg--assistant')].some((el) => el.textContent.includes(RECOVERED_REPLY)),
    'reject-twice-then-resolve /chat still renders the reply via retry'
  );

  // 5. LEO-036: always reject — warm failure bubble, typed message recoverable
  chatHandler = () => Promise.reject(new Error('stub network failure'));
  const LOST_MESSAGE = 'Please do not lose me';
  doc.getElementById('leo-input').value = LOST_MESSAGE;
  doc.getElementById('leo-send').click();
  await settle();
  check(
    [...doc.querySelectorAll('.leo-msg--assistant')].some((el) => el.textContent.includes('trouble reaching my brain')),
    'exhausted retries render the warm failure bubble'
  );
  check(
    doc.getElementById('leo-input').value === LOST_MESSAGE,
    'exhausted retries put the typed message back into the input'
  );
  chatHandler = null;

  // 5b. LEO-091: a reply whose markdown link holds a double quote must not be able to
  //     write an attribute into the anchor the renderer builds. Asserted on the parsed
  //     DOM, because what matters is the attributes the browser ends up with.
  const XSS_REPLY = 'Deals here: [x](https://a"onmouseover=alert`1`) today';
  chatHandler = () => Promise.resolve(json({ reply: XSS_REPLY }));
  doc.getElementById('leo-input').value = 'Any deals?';
  doc.getElementById('leo-send').click();
  await settle();
  const xssBubble = [...doc.querySelectorAll('.leo-msg--assistant')].pop();
  const xssEls = xssBubble ? [...xssBubble.querySelectorAll('*')] : [];
  const xssAttrs = xssEls.flatMap((el) => [...el.attributes].map((a) => a.name));
  check(!!xssBubble && xssBubble.textContent.includes('onmouseover'),
    'quote-bearing link reply renders (as text, not markup)');
  check(xssAttrs.filter((n) => n.startsWith('on')).length === 0,
    `no on* attribute is injected by a quote in a link URL (saw ${JSON.stringify(xssAttrs)})`);
  const xssAnchors = xssEls.filter((el) => el.tagName === 'A');
  check(
    xssAnchors.every((a) => [...a.attributes].every((x) => ['href', 'target', 'rel'].includes(x.name))),
    'anchors built from a quote-bearing URL carry only href/target/rel'
  );
  chatHandler = null;

  // 5c. LEO-069: the attacker-shaped form of the same thing — a quote that closes
  //     href early and opens a live attribute. Asserted on the anchor the renderer
  //     actually produced, so a regression shows up as a real DOM attribute.
  const HANDLER_REPLY = 'See [click](https://x" onmouseover="window.__leoXss=1) for more';
  chatHandler = () => Promise.resolve(json({ reply: HANDLER_REPLY }));
  doc.getElementById('leo-input').value = 'Tell me more';
  doc.getElementById('leo-send').click();
  await settle();
  const handlerBubble = [...doc.querySelectorAll('.leo-msg--assistant')].pop();
  const handlerAnchors = handlerBubble ? [...handlerBubble.querySelectorAll('a')] : [];
  check(handlerAnchors.length === 1,
    `quote-bearing link reply renders exactly one anchor (got ${handlerAnchors.length})`);
  check(handlerAnchors.length === 1 && handlerAnchors[0].getAttribute('onmouseover') === null,
    'the anchor carries no onmouseover attribute');
  check(win.__leoXss === undefined, 'no injected handler ran (window.__leoXss unset)');
  chatHandler = null;

  // 6. LEO-043: "Clear my history from the server" arms on the first tap and
  //    only posts /chat/forget on the second, under the CURRENT session token.
  const forgetBtn = doc.getElementById('leo-menu-forget');
  check(!!forgetBtn, 'server-forget menu item exists');
  const tokenBeforeForget = win.localStorage.getItem(`leo_session_${DOMAIN}`);

  forgetBtn.click();
  await flush();
  check(
    fetchCalls.filter((c) => c.url.includes('/chat/forget')).length === 0,
    'first tap on server-forget posts nothing (it only arms)'
  );
  check(forgetBtn.textContent.includes('tap again'), 'first tap relabels the item to ask for confirmation');

  forgetBtn.click();
  await settle();
  const forgetCall = fetchCalls.find((c) => c.url.includes('/chat/forget'));
  check(!!forgetCall && forgetCall.method === 'POST', 'second tap POSTs /chat/forget');
  const forgetBody = forgetCall ? JSON.parse(forgetCall.body) : {};
  check(
    forgetBody.domain === DOMAIN && forgetBody.sessionToken === tokenBeforeForget,
    "forget body carries this visitor's own domain and session token"
  );
  check(
    win.localStorage.getItem(`leo_session_${DOMAIN}`) !== tokenBeforeForget,
    'a fresh session token is minted after a successful forget'
  );
  check(
    [...doc.querySelectorAll('.leo-msg--assistant')].some((el) => el.textContent.includes('deleted from the server')),
    'a successful forget is confirmed in Leo\'s own voice'
  );
  check(
    !doc.body.textContent.includes(LOST_MESSAGE),
    'the transcript pane is empty after a forget'
  );
  check(forgetBtn.textContent.includes('from the server') && !forgetBtn.textContent.includes('tap again'),
    'the menu item disarms back to its normal label');

  // 7. LEO-093: a REFUSED forget must leave the session token alone. It is the
  //    only handle either side has on the transcript the server still holds, so
  //    minting a fresh one here orphaned that transcript: the retry Leo invites
  //    posted a brand-new token, deleted nothing, and the visitor could never
  //    erase the real one.
  const KEPT_MESSAGE = 'Please survive a failed forget';
  doc.getElementById('leo-input').value = KEPT_MESSAGE;
  doc.getElementById('leo-send').click();
  await settle();

  const tokenBeforeFailedForget = win.localStorage.getItem(`leo_session_${DOMAIN}`);
  forgetHandler = () => Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'down' }) });
  forgetBtn.click(); // arm
  await flush();
  forgetBtn.click(); // fire
  await settle();

  check(
    win.localStorage.getItem(`leo_session_${DOMAIN}`) === tokenBeforeFailedForget,
    'a refused forget keeps the session token the server knows the transcript by'
  );
  check(
    doc.body.textContent.includes(KEPT_MESSAGE),
    'a refused forget leaves the transcript on screen — nothing was deleted anywhere'
  );
  check(
    [...doc.querySelectorAll('.leo-msg--assistant')].some((el) => el.textContent.includes('nothing has been deleted yet')),
    'a refused forget says plainly that nothing was deleted'
  );

  // and the retry it invites has to reach the SAME transcript
  forgetHandler = null; // backend is back
  forgetBtn.click(); // arm
  await flush();
  forgetBtn.click(); // fire
  await settle();
  const retryCall = fetchCalls.filter((c) => c.url.includes('/chat/forget')).pop();
  check(
    !!retryCall && JSON.parse(retryCall.body).sessionToken === tokenBeforeFailedForget,
    'the retry after a refused forget posts the original token, not a fresh one'
  );
  check(
    win.localStorage.getItem(`leo_session_${DOMAIN}`) !== tokenBeforeFailedForget,
    'the retry succeeding then mints a fresh token'
  );
  check(
    !doc.body.textContent.includes(KEPT_MESSAGE),
    'the transcript pane is empty once the retry succeeds'
  );

  // 8. LEO-053: Escape dismisses the dialog and hands focus back to the bubble.
  //    Note this is NOT the close button's path, which minimises into the panel
  //    chip and hides the bubble outright.
  const pressEscape = () =>
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

  if (drawer.hidden) { bubble.click(); await flush(); }
  doc.getElementById('leo-input').focus(); // focus starts somewhere else, so the return is real
  check(doc.activeElement === doc.getElementById('leo-input'), 'precondition: focus is in the input');
  pressEscape();
  await flush();
  check(drawer.hidden === true, 'Escape on document hides the drawer');
  check(doc.activeElement === bubble, 'Escape returns focus to the bubble');
  check(bubble.getAttribute('aria-expanded') === 'false',
    'Escape leaves the bubble reporting aria-expanded="false"');

  // 9. LEO-053: quick-reply pills name their hotkey, and Escape must not be
  //    mistaken for one — the hotkey handler ignores every key it does not own.
  if (drawer.hidden) { bubble.click(); await flush(); }
  check(!drawer.hidden, 'precondition: drawer is open before the options scenario');
  chatHandler = () => Promise.resolve(json({ reply: 'Shall I book you in?', options: ['Yes', 'No'] }));
  doc.getElementById('leo-input').value = 'Can I book?';
  doc.getElementById('leo-send').click();
  await settle();
  chatHandler = null;

  const pills = [...doc.querySelectorAll('.leo-option-btn')];
  check(pills.length === 2, `quick-reply pills rendered (got ${pills.length})`);
  check(pills.length > 0 && pills.every((b) => b.type === 'button'),
    'every quick-reply pill is type="button"');
  check(
    pills.map((b) => b.getAttribute('aria-label')).join('|') === 'Yes (press Y)|No (press N)',
    `pill accessible names carry their hotkey (got ${JSON.stringify(pills.map((b) => b.getAttribute('aria-label')))})`
  );

  const chatCallsBeforeEscape = fetchCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/chat')).length;
  pressEscape();
  await settle();
  check(
    fetchCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/chat')).length === chatCallsBeforeEscape,
    'Escape while options are showing sends no message — the hotkey path did not fire'
  );
  check(doc.querySelectorAll('.leo-option-selected').length === 0,
    'Escape while options are showing selects no option');
  check(doc.querySelectorAll('.leo-option-btn').length === 2,
    'Escape while options are showing leaves the pills in place');
  check(drawer.hidden === true, 'Escape still closes the drawer while options are showing');

  // 9a. LEO-111: keeping the pills across a close is only safe because closing
  //     the drawer disarms the hotkey handler. The listener is on document, so
  //     while `activeOptions` was set with the widget closed, a `y` typed into
  //     the HOST page's own form field — `e.target` is not the widget's input,
  //     so that guard does not catch it — was preventDefault()ed and silently
  //     POSTed to /chat as the visitor's answer. Every close path leaks the same
  //     way (Escape, the close button, a second bubble click), which is why the
  //     fix guards the handler rather than clearing state in one of them.
  const hostInput = doc.createElement('input'); // stands in for the customer's own form field
  doc.body.appendChild(hostInput);
  const pressKey = (key, target) => {
    const ev = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    (target || doc).dispatchEvent(ev);
    return ev;
  };
  const chatPosts = () => fetchCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/chat')).length;

  check(doc.activeElement !== doc.getElementById('leo-input'),
    'precondition: focus is not in the widget input, so only drawer.hidden can stop the hotkey');
  const postsBeforeClosedHotkey = chatPosts();
  const closedKey = pressKey('y', hostInput);
  await settle();
  check(chatPosts() === postsBeforeClosedHotkey,
    'a quick-reply hotkey typed on the host page with the drawer closed posts nothing');
  check(closedKey.defaultPrevented === false,
    "that keypress is not preventDefault()ed — it still reaches the host page's own input");
  check(doc.querySelectorAll('.leo-option-selected').length === 0,
    'a hotkey with the drawer closed highlights no option');

  // ...and the guard must not have disabled the feature it protects.
  bubble.click();
  await flush();
  check(!drawer.hidden, 'precondition: the drawer reopens with the same pills still rendered');
  const reopenedKey = pressKey('y');
  await settle();
  check(chatPosts() === postsBeforeClosedHotkey + 1,
    'the same hotkey works again once the drawer is reopened');
  check(reopenedKey.defaultPrevented === true,
    'a hotkey the open drawer owns is preventDefault()ed');
  const sentByHotkey = fetchCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/chat')).pop();
  check(!!sentByHotkey && JSON.parse(sentByHotkey.body).message === 'Yes',
    `the reopened hotkey posts the option it names (got ${sentByHotkey && JSON.parse(sentByHotkey.body).message})`);

  // 9b. LEO-123: the other half of the same leak. The drawer is a floating
  //     panel and the host page stays interactive behind it, so an OPEN drawer
  //     does not make every keystroke on the page the widget's either. The
  //     handler exempted `e.target === input` — the widget's own field — and
  //     nothing else, so a `y` typed into the customer's own form while the
  //     pills were visible was still preventDefault()ed and silently POSTed.
  const renderPills = async () => {
    if (drawer.hidden) { bubble.click(); await flush(); }
    chatHandler = () => Promise.resolve(json({ reply: 'Shall I book you in?', options: ['Yes', 'No'] }));
    doc.getElementById('leo-input').value = 'Can I book?';
    doc.getElementById('leo-send').click();
    await settle();
    chatHandler = null;
  };

  await renderPills();
  check(!drawer.hidden && doc.querySelectorAll('.leo-option-btn').length === 2,
    'precondition: two pills are showing in an OPEN drawer');
  check(doc.getElementById('leo-widget').contains(hostInput) === false,
    'precondition: the stand-in host field is outside #leo-widget');

  const postsBeforeHostKey = chatPosts();
  const openHostKey = pressKey('y', hostInput);
  await settle();
  check(chatPosts() === postsBeforeHostKey,
    "a hotkey typed into a host-page <input> with the drawer OPEN posts nothing");
  check(openHostKey.defaultPrevented === false,
    "that keypress is not preventDefault()ed — the host field still gets its character");
  check(doc.querySelectorAll('.leo-option-selected').length === 0,
    'a hotkey from a host-page field highlights no option');
  check(doc.querySelectorAll('.leo-option-btn').length === 2,
    'the pills stay pending after a host-page keystroke');

  // A rich-text editor is the same leak without an <input> to match on: the
  // event target is a descendant of the contenteditable host, not the host.
  const hostEditor = doc.createElement('div');
  hostEditor.setAttribute('contenteditable', 'true');
  const editorChild = doc.createElement('span');
  editorChild.textContent = 'draft';
  hostEditor.appendChild(editorChild);
  doc.body.appendChild(hostEditor);
  const editorKey = pressKey('y', editorChild);
  await settle();
  check(chatPosts() === postsBeforeHostKey,
    'a hotkey typed inside a host-page contenteditable posts nothing');
  check(editorKey.defaultPrevented === false,
    'that keypress is not preventDefault()ed either — it reaches the host editor');
  hostEditor.remove();

  // ...and the open-drawer guard must not have disabled the feature either:
  // the same key, not aimed at a host field, still answers the pill.
  const widgetKey = pressKey('y');
  await settle();
  check(chatPosts() === postsBeforeHostKey + 1,
    'the same hotkey still answers the pill when it is not typed into a host field');
  check(widgetKey.defaultPrevented === true,
    'a hotkey the open drawer owns is still preventDefault()ed');

  // 9b-ii. The Enter half, under 'select' hotkey behaviour: a pending choice
  //        turns Enter into a send, and Enter pressed in the host page's own
  //        field must not trigger it (submitting their form is Enter's job).
  win.localStorage.setItem('leo_hotkey_behavior', 'select');
  await renderPills();
  pressKey('y');
  await settle();
  check(doc.querySelectorAll('.leo-option-selected').length === 1,
    "precondition: 'select' behaviour highlights the choice and waits for Enter");
  const postsBeforePendingEnter = chatPosts();
  const hostEnter = pressKey('Enter', hostInput);
  await settle();
  check(chatPosts() === postsBeforePendingEnter,
    'Enter in a host-page field with a pending choice posts nothing');
  check(hostEnter.defaultPrevented === false,
    "that Enter is not preventDefault()ed — the host page's own form can still submit");
  check(doc.querySelectorAll('.leo-option-selected').length === 1,
    'the pending choice is still pending after that Enter');
  const widgetEnter = pressKey('Enter');
  await settle();
  check(chatPosts() === postsBeforePendingEnter + 1,
    'Enter outside a host field still confirms the pending choice');
  check(widgetEnter.defaultPrevented === true, 'the confirming Enter is preventDefault()ed');
  const sentByEnter = fetchCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/chat')).pop();
  check(!!sentByEnter && JSON.parse(sentByEnter.body).message === 'Yes',
    `the confirming Enter posts the pending option (got ${sentByEnter && JSON.parse(sentByEnter.body).message})`);
  win.localStorage.removeItem('leo_hotkey_behavior');
  hostInput.remove();

  // 9c. LEO-069: an option label is model output, shaped by scraped page content
  //     and by what the visitor typed. It used to be interpolated into
  //     btn.innerHTML, so a label holding a tag ran inside the customer's page.
  //     The pill must show the label as literal text and build no element from it.
  if (drawer.hidden) { bubble.click(); await flush(); }
  const OPTION_XSS = '<img src=x onerror="window.__leoXss=1">';
  chatHandler = () => Promise.resolve(json({ reply: 'Pick one:', options: [OPTION_XSS, 'Something safe'] }));
  doc.getElementById('leo-input').value = 'What are my choices?';
  doc.getElementById('leo-send').click();
  await settle();
  chatHandler = null;

  const xssPills = [...doc.querySelectorAll('.leo-option-btn')];
  check(xssPills.length === 2, `tag-bearing option label still renders two pills (got ${xssPills.length})`);
  check(doc.querySelectorAll('.leo-options img').length === 0,
    'a tag-bearing option label builds no img element');
  check(xssPills.length === 2 && xssPills[0].textContent === `1${OPTION_XSS}`,
    `the option label shows as literal text behind its hotkey (got ${JSON.stringify(xssPills[0]?.textContent)})`);
  check(xssPills.length === 2 && xssPills[0].querySelectorAll('*').length === 1,
    'the pill has exactly one child element — the hotkey span');
  check(win.__leoXss === undefined, 'no injected handler ran from an option label');

  // 10. LEO-069: the minimised panel chip interpolated the entity name, which
  //     arrives from the backend. Drive the name through /chat/history (the path
  //     that sets it) and then minimise, which is what builds the chip.
  const ENTITY_XSS = '<b>x</b>';
  historyHandler = () => json({ messages: [], hasMore: false, entityConfig: { name: ENTITY_XSS, linksOpenInNewTab: true } });
  if (drawer.hidden) { bubble.click(); await flush(); }
  doc.getElementById('leo-menu-clear').click(); // resets locally, which re-runs loadHistory()
  await settle();
  historyHandler = null;
  check(doc.getElementById('leo-header-title')?.textContent === `\u{1F981} ${ENTITY_XSS}`,
    'precondition: the tag-bearing entity name is in play');

  doc.getElementById('leo-close').click(); // minimise -> addToPanel() builds the chip
  await flush();
  const chipNameEl = doc.querySelector('.leo-panel-chip-name');
  check(!!chipNameEl, 'minimising builds the panel chip');
  check(!!chipNameEl && chipNameEl.textContent === ENTITY_XSS,
    `the chip shows the entity name as literal text (got ${JSON.stringify(chipNameEl?.textContent)})`);
  check(!!chipNameEl && chipNameEl.querySelectorAll('*').length === 0,
    'the chip name builds no element from the entity name');
  check(!!doc.querySelector('.leo-panel-chip-icon'),
    'the chip keeps its icon span — rendered output is unchanged');

  // 11. LEO-113: aria-live used to sit on #leo-messages, the same pane that
  //     loadHistory bulk-inserts a restored transcript into and that setLoading
  //     appends the "…" typing bubble to. Opening the drawer therefore made the
  //     screen reader queue the entire restored transcript, and every send
  //     announced an ellipsis. The region is now scoped to what ARRIVED.
  const reopen = async () => {
    if (!drawer.hidden) return;
    const chip = doc.querySelector('.leo-panel-chip'); // section 10 left it minimised
    if (chip) chip.click(); else bubble.click();
    await flush();
    await flush();
  };
  const spoken = (from) => announcements.slice(from);

  // 11a. a restored transcript is not news. Driven through the clear-conversation
  //      path, which is the one place loadHistory can be made to run again.
  const histMsgs = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `restored transcript line ${i}`,
    timestamp: new Date(1700000000000 + i * 1000).toISOString(),
  }));
  historyHandler = () => json({
    messages: histMsgs,
    hasMore: true,
    lastTopic: 'opening hours',
    entityConfig: { linksOpenInNewTab: true },
  });
  await reopen();
  check(!drawer.hidden, 'precondition: the drawer is open before the live-region scenario');
  const beforeRestore = announcements.length;
  doc.getElementById('leo-menu-clear').click(); // resets locally, which re-runs loadHistory()
  await settle();
  historyHandler = null;

  const restoredBubbles = [...doc.querySelectorAll('.leo-msg')].filter((el) =>
    el.textContent.includes('restored transcript line'));
  check(restoredBubbles.length === 20,
    `precondition: all 20 history messages are in the pane (got ${restoredBubbles.length})`);
  const onRestore = spoken(beforeRestore);
  check(onRestore.every((t) => !t.includes('restored transcript line')),
    `restoring 20 messages announces none of them (got ${JSON.stringify(onRestore)})`);
  check(onRestore.length === 1 && onRestore[0].includes('opening hours'),
    `exactly one thing is announced on open — the greeting (got ${JSON.stringify(onRestore)})`);

  // 11b. a send announces Leo's reply, and only that: not the ellipsis the
  //      typing bubble is made of, and not the visitor's own words back at them.
  const HOURS_REPLY = 'We open at nine on weekdays.';
  const TYPED = 'what are your hours';
  chatHandler = () => Promise.resolve(json({ reply: HOURS_REPLY }));
  const beforeSend = announcements.length;
  doc.getElementById('leo-input').value = TYPED;
  doc.getElementById('leo-send').click();
  await settle();
  chatHandler = null;
  const onSend = spoken(beforeSend);
  check(onSend.length === 1 && onSend[0] === HOURS_REPLY,
    `a send announces Leo's reply and nothing else (got ${JSON.stringify(onSend)})`);
  check(onSend.every((t) => !t.includes('\u2026')),
    'the "…" typing bubble is never announced');
  check(onSend.every((t) => !t.includes(TYPED)),
    "the visitor's own message is not announced back at them");

  // 11c. the announcement is the RENDERED text. Announcing the raw reply would
  //      read markdown punctuation out loud.
  chatHandler = () => Promise.resolve(json({
    reply: 'We sell **sourdough** and [rye](https://example.com/rye) daily.',
  }));
  const beforeMarkdown = announcements.length;
  doc.getElementById('leo-input').value = 'What bread?';
  doc.getElementById('leo-send').click();
  await settle();
  chatHandler = null;
  const onMarkdown = spoken(beforeMarkdown);
  check(onMarkdown.length === 1 && onMarkdown[0] === 'We sell sourdough and rye daily.',
    `a markdown reply is announced as prose, not punctuation (got ${JSON.stringify(onMarkdown)})`);

  // 11f. LEO-122: "spoken as prose" has to survive more than one block element.
  //      msg.textContent concatenates the text nodes of the rendered tree with
  //      no separator, so a bulleted reply reached the screen reader as a single
  //      run-together word and two paragraphs as "...9-5.Anything else?".
  chatHandler = () => Promise.resolve(json({
    reply: 'We bake these daily:\n- rye\n- sourdough',
  }));
  const beforeBullets = announcements.length;
  doc.getElementById('leo-input').value = 'List the breads';
  doc.getElementById('leo-send').click();
  await settle();
  chatHandler = null;
  const onBullets = spoken(beforeBullets);
  check(onBullets.length === 1 && onBullets[0] === 'We bake these daily: rye. sourdough',
    `list items are announced one segment each (got ${JSON.stringify(onBullets)})`);
  check(onBullets.every((t) => !t.includes('ryesourdough')),
    'two <li> texts never flatten into one word');

  //      And the separator must not double up punctuation the reply already has.
  chatHandler = () => Promise.resolve(json({
    reply: 'Our hours are 9-5.\n\nAnything else?',
  }));
  const beforeParas = announcements.length;
  doc.getElementById('leo-input').value = 'hours please';
  doc.getElementById('leo-send').click();
  await settle();
  chatHandler = null;
  const onParas = spoken(beforeParas);
  check(onParas.length === 1 && onParas[0] === 'Our hours are 9-5. Anything else?',
    `consecutive paragraphs are announced as two sentences (got ${JSON.stringify(onParas)})`);

  // 11d. assigning identical text is not a mutation, so a live region that was
  //      not blanked first would say nothing the second time — and the reply that
  //      repeats most is the warm failure bubble, when the backend is down.
  const REPEATED = 'Sorry, something went wrong. Please try again!';
  chatHandler = () => Promise.resolve(json({ reply: REPEATED }));
  const beforeRepeat = announcements.length;
  doc.getElementById('leo-input').value = 'hello?';
  doc.getElementById('leo-send').click();
  await settle();
  doc.getElementById('leo-input').value = 'hello again?';
  doc.getElementById('leo-send').click();
  await settle();
  chatHandler = null;
  const onRepeat = spoken(beforeRepeat);
  check(onRepeat.length === 2 && onRepeat.every((t) => t === REPEATED),
    `an identical consecutive reply is announced both times (got ${JSON.stringify(onRepeat)})`);

  // 11e. closing drops the last announcement, so a reopen cannot re-speak a
  //      reply the visitor has already dismissed.
  check(!drawer.hidden, 'precondition: the drawer is still open');
  pressEscape();
  await settle();
  check((announcer?.textContent || '') === '',
    `closing the drawer empties the live region (got ${JSON.stringify(announcer?.textContent)})`);

  // 2b. every network call went to LEO_BACKEND_URL
  const offBackend = fetchCalls.filter((c) => !c.url.startsWith(BACKEND));
  check(fetchCalls.length > 0 && offBackend.length === 0,
    `all ${fetchCalls.length} fetch calls target window.LEO_BACKEND_URL`);
  if (offBackend.length) console.error('  off-backend calls:', offBackend.map((c) => c.url));

  if (failures.length) {
    console.error(`\nsmoke: ${failures.length} assertion(s) failed`);
    process.exit(1);
  }
  console.log('\nsmoke: all assertions passed');
  process.exit(0); // explicit — the widget leaves a 30s health-poll timer pending
} catch (err) {
  console.error('smoke: widget failed to load or run:\n', err);
  process.exit(1);
}
