// Signs in, switches account and signs out in one Chrome tab, and checks that the other open tabs follow.
//   npm run test:cross-tab-auth            (builds dist/ automatically if missing or built for other origins)
//   npm run test:cross-tab-auth -- --build (rebuilds dist/ first after local edits)
// The tabs share one browser profile, so supabase-js uses the real storage events, BroadcastChannel and Web Locks.
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {ensureBuild, listen, openChrome, servePages} from './chrome.mjs';
import {ANN, BO, authServer} from './cross-tab-auth-api.mjs';

const {values: flags} = parseArgs({options: {chrome: {type: 'string'}, build: {type: 'boolean'}}});
const PATIENCE = 20_000;
const SESSION_KEY = 'sb-127-auth-token';
const LOCK = `lock:${SESSION_KEY}`;
const OWNED = [ANN.shelf, ANN.cartridge, BO.shelf, BO.cartridge];

ensureBuild({rebuild: Boolean(flags.build)});
const server = authServer();
const api = await listen((req, res) => server.handle(req, res).catch(err => res.writeHead(500).end(String(err))));
const site = await listen(servePages(api.origin));
const chrome = await openChrome(flags.chrome);

async function until(what, ready) {
  let last;
  for (const deadline = performance.now() + PATIENCE; performance.now() < deadline; await sleep(25)) {
    // A page that is navigating cannot answer yet.
    last = await ready().catch(err => err.message);
    if (last === true) return;
  }
  throw new Error(`${what}: still not true after ${PATIENCE / 1000} seconds${typeof last === 'string' ? ` (${last})` : ''}`);
}

// Runs inside the page. Records every state React commits, so content that shows for one frame is still seen.
function record(owned) {
  window.seen = [];
  const note = () => {
    const html = document.querySelector('#root')?.innerHTML || '';
    const now = owned.filter(words => html.includes(words)).join();
    if (now !== window.seen.at(-1)) window.seen.push(now);
  };
  new MutationObserver(note).observe(document, {childList: true, subtree: true, attributes: true, characterData: true});
}

// What a tab without working cross-tab events has: no BroadcastChannel and no storage events.
function deafen() {
  delete window.BroadcastChannel;
  window.addEventListener('storage', event => event.stopImmediatePropagation(), true);
}

async function openTab(profile, tabs, path, {deaf = false} = {}) {
  const tab = {loads: 0, requests: [], problems: []};
  const {send, targetId} = await chrome.tab(({method, params}) => {
    if (method === 'Page.frameNavigated' && !params.frame.parentId) tab.loads += 1;
    if (method === 'Network.requestWillBeSent') tab.requests.push({url: params.request.url, user: server.ownerOf(params.request.headers.Authorization)});
    if (method === 'Network.responseReceived' && params.response.status >= 400) tab.problems.push(`${params.response.status} from ${params.response.url}`);
    if (method === 'Runtime.exceptionThrown') tab.problems.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
  }, profile);
  tab.path = path;
  tabs.push(tab);
  tab.run = async (fn, ...args) => {
    const {result, exceptionDetails} = await send('Runtime.evaluate', {expression: `(${fn})(${args.map(arg => JSON.stringify(arg)).join()})`, awaitPromise: true, returnByValue: true});
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  tab.text = words => until(`${path} says “${words}”`, () => tab.run(wanted => document.body.innerText.includes(wanted), words));
  tab.click = name => until(`${path} has a “${name}” button`, () => tab.run(wanted => {
    const button = [...document.querySelectorAll('button')].find(element => (element.getAttribute('aria-label') || element.innerText).trim() === wanted && !element.disabled);
    button?.click();
    return Boolean(button);
  }, name));
  tab.shows = words => until(`${path} shows ${words || 'nothing of either account'}`, async () => await tab.run(() => window.seen.at(-1)) === words);
  // Minimizing the window hides the page for real, visibilitychange included.
  tab.setHidden = async hidden => {
    const {windowId} = await chrome.send('Browser.getWindowForTarget', {targetId});
    await chrome.send('Browser.setWindowBounds', {windowId, bounds: {windowState: hidden ? 'minimized' : 'normal'}});
    await until(`${path} is ${hidden ? 'hidden' : 'visible'}`, async () => await tab.run(() => document.hidden) === hidden);
  };
  // From here on: what the tab showed and whose token it sent.
  tab.mark = async () => {
    const sent = tab.requests.length;
    const loads = tab.loads;
    await tab.run(() => {window.seen = window.seen.slice(-1);});
    return {
      seen: () => tab.run(() => window.seen),
      senders: () => [...new Set(tab.requests.slice(sent).map(({user}) => user?.email).filter(Boolean))],
      reloads: () => tab.loads - loads,
    };
  };
  await Promise.all(['Page', 'Runtime', 'Network'].map(domain => send(`${domain}.enable`)));
  const setup = `(${record})(${JSON.stringify(OWNED)});${deaf ? `(${deafen})();` : ''}`;
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `if (location.origin === ${JSON.stringify(site.origin)}) {${setup}}`});
  await send('Page.navigate', {url: site.origin + path});
  return tab;
}

const nameShown = user => `Account: ${user.user_metadata.full_name}`;
const signedIn = (tab, user) => until(`${tab.path} header names ${user.email}`, () => tab.run(label => Boolean(document.querySelector(`button[aria-label="${label}"]`)), nameShown(user)));

// The app's own Google sign-in, with the made-up server in Google's place.
async function signIn(tab, user) {
  server.signingIn = user;
  await tab.click('Sign in');
  await signedIn(tab, user);
}
async function fromMenu(tab, user, item) {
  await tab.click(nameShown(user));
  await tab.click(item);
}
async function openGame(tab, user) {
  await tab.click(`Play ${user.shelf}`);
  await until(`${tab.path} opens the game`, () => tab.run(() => Boolean(document.querySelector('iframe.kids-frame'))));
}

const checks = {
  async 'signing in reaches a tab that is already open'(open) {
    const [first, kids] = await Promise.all([open('/arcade'), open('/arcade/kids')]);
    await kids.text('hold Parents to open the games');
    const since = await kids.mark();
    await signIn(first, ANN);
    await kids.shows(ANN.shelf);
    assert.deepEqual(await since.seen(), ['', ANN.shelf]);
    assert.equal(since.reloads(), 0);
  },

  async 'switching account closes the last account’s game and data everywhere'(open) {
    const first = await open('/arcade');
    await signIn(first, ANN);
    const [kids, saves] = await Promise.all([open('/arcade/kids'), open('/arcade/saves')]);
    await openGame(kids, ANN);
    await saves.shows(ANN.cartridge);
    const since = {kids: await kids.mark(), saves: await saves.mark()};

    // While Bo's data is on its way, nothing of Ann's may stay or come back from this browser's cache.
    const shelf = server.hold((path, user) => user?.id === BO.id && ['/arcade/package', '/arcade/vault'].includes(path));
    server.signingIn = BO;
    await fromMenu(first, ANN, 'Switch account');
    await signedIn(first, BO);
    await Promise.all([kids.shows(''), saves.shows('')]);
    assert.equal(await kids.run(() => document.querySelector('iframe')), null);
    assert.equal(await kids.run(() => JSON.parse(localStorage.getItem('arcade.kids.catalog.v1')).owner), ANN.id, 'Ann’s cached shelf should still be there to leak');
    shelf.release();

    await Promise.all([kids.shows(BO.shelf), saves.shows(BO.cartridge)]);
    assert.deepEqual(await since.kids.seen(), [ANN.shelf, '', BO.shelf]);
    assert.deepEqual(await since.saves.seen(), [ANN.cartridge, '', BO.cartridge]);
    for (const tab of Object.values(since)) {
      assert.deepEqual(tab.senders(), [BO.email]);
      assert.equal(tab.reloads(), 0);
    }
  },

  async 'a hidden tab that missed the sign-out signs out when it is shown again'(open) {
    const first = await open('/arcade');
    await signIn(first, ANN);
    const kids = await open('/arcade/kids', {deaf: true});
    await openGame(kids, ANN);
    await kids.setHidden(true);
    const since = await kids.mark();
    await fromMenu(first, ANN, 'Sign out');
    await until('the session is gone', () => first.run(key => localStorage.getItem(key) === null, SESSION_KEY));
    await first.text('Sign in');
    assert.deepEqual(await since.seen(), [ANN.shelf], 'the hidden tab should have missed the sign-out');
    await kids.setHidden(false);
    await kids.text('hold Parents to open the games');
    assert.deepEqual(await since.seen(), [ANN.shelf, '']);
    assert.deepEqual(since.senders(), []);
    assert.equal(since.reloads(), 0);
  },

  async 'two tabs waking with an expired session refresh it once'(open) {
    const first = await open('/arcade');
    await signIn(first, ANN);
    const kids = await open('/arcade/kids');
    const tabs = [first, kids];
    await kids.shows(ANN.shelf);
    await Promise.all(tabs.map(tab => tab.setHidden(true)));
    const since = await Promise.all(tabs.map(tab => tab.mark()));

    // A queued Supabase tick can still run after the window is hidden.
    server.refreshes.length = 0;
    const refresh = server.hold(path => path === '/auth/v1/token');
    const old = await first.run((key, lock) => navigator.locks.request(lock, () => {
      const session = JSON.parse(localStorage.getItem(key));
      if (!session?.refresh_token || !session.access_token) throw new Error('Missing signed-in session before expiry');
      localStorage.setItem(key, JSON.stringify({...session, expires_at: 1}));
      return session;
    }), SESSION_KEY, LOCK);
    const stored = tab => tab.run(key => JSON.parse(localStorage.getItem(key)), SESSION_KEY);
    await until('the other tab sees the expired session', async () => (await stored(kids))?.expires_at === 1);
    const lockUsers = () => first.run(async lock => {
      const {held, pending} = await navigator.locks.query();
      return new Set([...held, ...pending].filter(({name}) => name === lock).map(({clientId}) => clientId)).size;
    }, LOCK);
    const refreshed = async () => {
      const [one, two] = await Promise.all(tabs.map(stored));
      return Boolean(one?.access_token && one.access_token !== old.access_token && one.access_token === two?.access_token);
    };
    await kids.setHidden(false);
    await until('the kids tab starts refreshing', async () => refresh.arrived === 1);
    // Chromium can grant the next Web Lock before that renderer sees the localStorage write.
    // Queue ahead of the other tab and let it through only once both caches agree.
    try {
      await kids.run(lock => {
        const {promise, resolve} = Promise.withResolvers();
        window.letGo = resolve;
        navigator.locks.request(lock, () => promise);
      }, LOCK);
      await until('the kids tab queues the barrier', () => kids.run(async lock => {
        const {held, pending} = await navigator.locks.query();
        const owner = held.find(({name}) => name === lock);
        return pending.some(({name, clientId}) => name === lock && clientId === owner?.clientId);
      }, LOCK));
      await first.setHidden(false);
      await until('both tabs want to refresh', async () => refresh.arrived > 1 || (refresh.arrived === 1 && await lockUsers() === 2));
      assert.equal(refresh.arrived, 1, 'both tabs sent the same refresh token');
      refresh.release();
      await until('both tabs see the refreshed session', refreshed);
    } finally {
      await kids.run(() => { window.letGo?.(); delete window.letGo; });
    }
    await until('both tabs are done refreshing', async () => await lockUsers() === 0 && await refreshed());
    assert.deepEqual(server.refreshes, [old.refresh_token]);

    // The next account load in each tab uses the new token.
    await until('the open shelf reloads', async () => since[1].senders().length > 0);
    await Promise.all([signedIn(first, ANN), kids.shows(ANN.shelf)]);
    for (const tab of since) assert.equal(tab.reloads(), 0);
    assert.deepEqual(server.refreshes, [old.refresh_token]);
  },
};

let failed = 0;
try {
  for (const [name, check] of Object.entries(checks)) {
    const tabs = [];
    // Each check starts signed out with nothing stored.
    const profile = await chrome.profile();
    const began = performance.now();
    try {
      await check((path, options) => openTab(profile, tabs, path, options));
      for (const tab of tabs) assert.deepEqual(tab.problems, [], tab.path);
      console.log(`✓ ${name} (${Math.round(performance.now() - began)} ms)`);
    } catch (err) {
      failed += 1;
      console.log(`✗ ${name}\n  ${err.message.replaceAll('\n', '\n  ')}`);
      console.log('  server.refreshes:', server.refreshes);
      for (const {path, problems, loads} of tabs) console.log(`  ${path}: ${loads} loads${problems.map(problem => `\n    ${problem}`).join('')}`);
    }
    server.releaseAll();
    await chrome.send('Target.disposeBrowserContext', {browserContextId: profile});
  }
} finally {
  await chrome.close();
  for (const {server: running} of [api, site]) {running.closeAllConnections(); running.close();}
}
process.exitCode = failed ? 1 : 0;
