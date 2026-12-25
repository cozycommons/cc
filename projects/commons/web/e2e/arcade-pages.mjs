// Opens every arcade page in Chrome and clicks its links, cards and buttons.
//   npm run build && node e2e/arcade-pages.mjs                 made-up data, signed out and signed in
//   node e2e/arcade-pages.mjs --visitor phone-signed-in     one kind of visitor, as each CI job does
//   node e2e/arcade-pages.mjs --live https://cozycommons.dev   the live site, signed out, links only
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {availableParallelism, tmpdir} from 'node:os';
import {extname, join, normalize} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {USER, reply, session} from './arcade-pages-api.mjs';

const {values: flags} = parseArgs({options: {live: {type: 'string'}, shots: {type: 'string'}, chrome: {type: 'string'}, visitor: {type: 'string'}}});
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
// The addresses CI builds with. The test server swaps them for its own.
const BUILT_FOR = ['http://127.0.0.1:8000', 'http://127.0.0.1:54321'];
const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2'};
const PATIENCE = 20_000;
const TIME_LIMIT = 10 * 60_000;
const SIZES = {desktop: [1280, 900], phone: [390, 844]};
const EVERYONE = Object.keys(SIZES).flatMap(size => (flags.live ? [false] : [false, true]).map(signedIn => ({name: `${size}-${signedIn ? 'signed-in' : 'signed-out'}`, size, signedIn})));
const VISITORS = EVERYONE.filter(({name}) => !flags.visitor || name === flags.visitor);
if (!VISITORS.length) throw new Error(`--visitor must be one of ${EVERYONE.map(({name}) => name).join(', ')}.`);
const TABS = Math.min(4, Math.max(1, Math.floor(availableParallelism() / VISITORS.length)));
// Tetris Friends opens on its own mode menu, under the name its package gives it.
const SAME_GAME = {'Blocks and Friends': 'Tetris Friends'};
const CHROME = flags.chrome || process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe')].find(existsSync);
if (!CHROME) throw new Error('Chrome was not found. Pass --chrome or set CHROME_PATH.');

const listen = handler => new Promise(resolve => {
  const server = createServer(handler).listen(0, '127.0.0.1', () => resolve({server, origin: `http://127.0.0.1:${server.address().port}`}));
});

const unknown = new Set();
async function api(req, res) {
  const url = new URL(req.url, 'http://api');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const send = (status, type, body) => res.writeHead(status, {'Content-Type': type, 'Access-Control-Allow-Origin': base, 'Access-Control-Allow-Headers': '*, Authorization', 'Access-Control-Allow-Methods': '*'}).end(body);
  const json = value => send(200, 'application/json', JSON.stringify(value));
  if (req.method === 'OPTIONS') return send(204, 'text/plain');
  if (url.pathname === '/favicon.ico') return send(204, 'image/x-icon');
  if (url.pathname === '/fridge/library') return json({items: []});
  if (url.pathname.startsWith('/art/')) return send(200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#36648b"/></svg>');
  if (/^\/arcade\/(frame|w\/|bo1\/web)/.test(url.pathname)) return send(200, 'text/html', '<!doctype html><title>Made-up game</title><p>Game</p>');
  if (url.pathname.startsWith('/auth/v1/authorize')) return send(200, 'text/html', '<!doctype html><title>Made-up sign-in</title>');
  if (url.pathname.startsWith('/auth/v1/')) return json(url.pathname.endsWith('/user') ? USER : {});
  if (url.pathname === '/account') return json({user_id: USER.id, display_name: 'Ann Example', avatar_url: null, email: USER.email});
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  const answer = url.pathname.startsWith('/arcade/') ? reply(req.method, url.pathname.slice(8), url.searchParams, body, `http://${req.headers.host}`) : null;
  if (!answer) unknown.add(`${req.method} ${url.pathname}`);
  if (answer instanceof Uint8Array) return send(200, 'application/octet-stream', answer);
  return json(answer || {});
}

function pages(apiOrigin) {
  const files = new Map();
  async function load(pathname) {
    const file = join(DIST, normalize(decodeURIComponent(pathname)));
    const found = extname(file) && file.startsWith(DIST) && existsSync(file);
    if (extname(file) && !found) return null;
    const type = TYPES[found ? extname(file) : '.html'] || 'application/octet-stream';
    const body = await readFile(found ? file : join(DIST, 'index.html'));
    return {type, body: /html|javascript/.test(type) ? BUILT_FOR.reduce((text, origin) => text.replaceAll(origin, apiOrigin), body.toString()) : body};
  }
  return async (req, res) => {
    const {pathname} = new URL(req.url, 'http://app');
    if (!files.has(pathname)) files.set(pathname, load(pathname));
    const file = await files.get(pathname);
    if (!file) return res.writeHead(404).end();
    return res.writeHead(200, {'Content-Type': file.type, 'Cache-Control': pathname.startsWith('/assets/') ? 'max-age=3600' : 'no-cache'}).end(file.body);
  };
}

async function openChrome() {
  const profile = await mkdtemp(join(tmpdir(), 'arcade-pages-'));
  // Avoids a failed Windows sign-in for each fresh test profile.
  if (process.platform === 'win32') await writeFile(join(profile, 'Local State'), '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"15000000000000000"}}');
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-features=BackForwardCache,SpareRendererForSitePerProcess', '--disable-gpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank']);
  const address = await new Promise((resolve, reject) => {
    let log = '';
    chrome.stderr.on('data', data => {log += data; const found = /ws:\/\/\S+/.exec(log); if (found) resolve(found[0]);});
    chrome.once('error', reject);
    chrome.once('exit', () => reject(new Error(`Chrome closed early.\n${log}`)));
  });
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => {socket.onopen = resolve; socket.onerror = reject;});
  let last = 0;
  const waiting = new Map();
  const listeners = new Map();
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (!message.id) {
      const listener = listeners.get(message.sessionId);
      if (typeof listener === 'function') listener(message);
      return;
    }
    const call = waiting.get(message.id);
    if (message.error) call?.reject(new Error(message.error.message));
    else call?.resolve(message.result);
  };
  const failAll = reason => {for (const {reject} of waiting.values()) reject(new Error(reason));};
  socket.onclose = () => failAll('Chrome closed');
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {reject(new Error('Chrome closed')); return;}
    const id = ++last;
    const timer = setTimeout(() => waiting.get(id)?.reject(new Error(`${method} got no answer`)), 2 * PATIENCE);
    const done = settle => value => {clearTimeout(timer); waiting.delete(id); settle(value);};
    waiting.set(id, {resolve: done(resolve), reject: done(reject)});
    socket.send(JSON.stringify({id: last, method, params, sessionId}));
  });
  return {
    // Each tab has its own storage, so signing out in one cannot affect another.
    async tab(onEvent) {
      const {browserContextId} = await send('Target.createBrowserContext');
      const {targetId} = await send('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
      listeners.set(sessionId, onEvent);
      return (method, params) => send(method, params, sessionId);
    },
    async close() {
      const closed = new Promise(resolve => {if (chrome.exitCode === null && chrome.signalCode === null) chrome.once('exit', resolve); else resolve();});
      await send('Browser.close').catch(() => chrome.kill());
      await closed;
      await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
    },
  };
}

// Runs inside the page.
function helpers() {
  const seen = element => element.checkVisibility({opacityProperty: true, visibilityProperty: true}) && element.getClientRects().length > 0;
  const name = element => (element.getAttribute('aria-label') || element.innerText || element.title || '').trim().replace(/\s+/g, ' ');
  const canvas = Object.assign(document.createElement('canvas'), {width: 1, height: 1}).getContext('2d', {willReadFrequently: true});
  const rgba = color => {
    canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1);
    return [...canvas.getImageData(0, 0, 1, 1).data];
  };
  const light = ([r, g, b]) => [r, g, b].map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  // The best contrast the text has against anything painted behind it, or null over a picture.
  const contrast = element => {
    const text = light(rgba(getComputedStyle(element).color));
    const behind = [];
    for (let at = element; at; at = at.parentElement) {
      const {backgroundColor, backgroundImage} = getComputedStyle(at);
      if (backgroundImage.includes('url(')) return null;
      const colors = [backgroundColor, ...(backgroundImage.match(/(?:rgba?|color|oklch|oklab|hsla?)\([^()]*\)/g) || [])].map(rgba);
      behind.push(...colors.filter(color => color[3] > 60));
      if (colors.some(color => color[3] > 250)) break;
    }
    return Math.max(0, ...behind.map(light).map(back => (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05)));
  };
  const CONTROLS = 'button:not([disabled]),[role=tab]:not([data-disabled]),[role=radio]:not([data-disabled]),summary';
  let aim = null;
  addEventListener('pointerdown', ({target}) => console.debug('arcade-press', Boolean(aim?.contains(target) || target.contains(aim) || target.closest('label')?.contains(aim))), true);
  // The Kids page turns from night to day at 6, which would swap its sun button halfway through.
  Date.prototype.getHours = () => 12;
  let changed = performance.now();
  new MutationObserver(() => {changed = performance.now();}).observe(document, {childList: true, subtree: true});
  window.arcadeCheck = {
    links: () => [...document.querySelectorAll('a[href]')].map((a, n) => ({n, label: name(a), href: a.origin === location.origin && !a.target ? a.pathname + a.search : null, card: a.matches('.home-card-link, .home-play'), shown: seen(a),
      shared: Boolean(a.closest('header')), starts: a.matches('.home-card-link') && a.closest('.home-card').querySelector('.home-card-foot > span').textContent === 'Play'}))
      .filter(link => link.shown && /^\/(arcade|account\?next=)/.test(link.href || '')),
    controls: () => [...document.querySelectorAll(CONTROLS)].map((b, n) => ({n, label: name(b), shown: seen(b), shared: Boolean(b.closest('header'))}))
      // Full screen would take over the window every tab shares.
      .filter(b => b.shown && b.label !== 'Fullscreen'),
    async point(kind, {n, label}, wait) {
      const same = () => {
        const all = [...document.querySelectorAll(kind === 'link' ? 'a[href]' : CONTROLS)];
        return all[n] && name(all[n]) === label && seen(all[n]) ? all[n] : all.find(element => name(element) === label && seen(element));
      };
      let element = same();
      for (let tries = 0; !element && tries < wait / 100; tries += 1) {await new Promise(resolve => setTimeout(resolve, 100)); element = same();}
      aim = element;
      if (!element) return null;
      element.scrollIntoView({block: 'center', behavior: 'instant'});
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const spots = [...element.getClientRects()].map(box => [box.x + box.width / 2, box.y + box.height / 2]);
      const spot = spots.find(([x, y]) => {const hit = document.elementFromPoint(x, y); return hit && (element.contains(hit) || hit.contains(element) || hit.closest('label')?.contains(element));});
      return spot || 'covered';
    },
    started: () => document.querySelector('.arcade-board iframe, .kids-frame')?.title.replace(/ game$/, '') || null,
    unfinished: () => document.readyState !== 'complete' || Boolean(document.querySelector('.arcade-skel, .is-opening')) || /^(Opening|Loading|Starting)\b.*…$/im.test(document.querySelector('#root')?.innerText || ''),
    // A slow computer can leave gaps between updates, so this waits for a free moment first.
    async busy() {
      if (this.unfinished()) return true;
      await new Promise(resolve => requestIdleCallback(resolve, {timeout: 2000}));
      return performance.now() - changed < 350 || this.unfinished();
    },
    problems() {
      const found = [];
      for (const animation of document.getAnimations()) if (animation instanceof CSSTransition) animation.finish();
      const text = document.querySelector('#root')?.innerText.trim() || '';
      // A Kids game fills the whole page, with only a way back.
      if (!document.querySelector('.kids-frame')) {
        if (text.length < 20) found.push('the page is empty');
        if (![...document.querySelectorAll('h1')].some(seen)) found.push('no main heading');
      }
      for (const alert of document.querySelectorAll('[role=alert]')) if (seen(alert) && alert.innerText.trim()) found.push(`shows an error: ${alert.innerText.trim().slice(0, 120)}`);
      if (document.documentElement.scrollWidth > innerWidth + 1) found.push(`scrolls sideways by ${document.documentElement.scrollWidth - innerWidth}px`);
      for (const img of document.images) if (img.complete && !img.naturalWidth && img.getAttribute('src') && seen(img)) found.push(`missing picture ${img.getAttribute('src').slice(0, 80)}`);
      for (const control of document.querySelectorAll('button,a[href],[role=tab],[role=radio]')) if (seen(control) && !name(control) && !control.querySelector('img[alt]:not([alt=""]),svg title') && !control.labels?.length && !control.getAttribute('aria-labelledby')) found.push(`a ${control.tagName.toLowerCase()} has no name: ${control.outerHTML.slice(0, 90)}`);
      const walker = document.createTreeWalker(document.querySelector('#root'), NodeFilter.SHOW_TEXT);
      for (const checked = new Set(); walker.nextNode();) {
        const element = walker.currentNode.parentElement;
        const words = walker.currentNode.nodeValue.trim();
        if (!words || checked.has(element) || element.closest('svg,style,script,[disabled],[data-disabled],[aria-disabled=true],[aria-hidden=true],.sr-only') || !seen(element)) continue;
        checked.add(element);
        const ratio = contrast(element);
        if (ratio !== null && ratio < 3) found.push(`hard to read (contrast ${ratio.toFixed(1)}): “${words.slice(0, 50)}”`);
      }
      return [...new Set(found)];
    },
  };
}

async function openTab(chrome, base, {name, size, signedIn}, {problems, reached}) {
  let errors = [];
  let lastEvent = 0;
  let loaded = false;
  let pressed = null;
  const pending = new Map();
  const send = await chrome.tab(({method, params}) => {
    if (method.startsWith('Network.')) lastEvent = performance.now();
    if (method === 'Page.loadEventFired') loaded = true;
    if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      loaded = false;
      // Chrome never says how the last page's unfinished requests ended.
      for (const [id, {loaderId}] of pending) if (loaderId !== params.frame.loaderId) pending.delete(id);
    }
    if (method === 'Network.requestWillBeSent' && ['Fetch', 'XHR', 'Script', 'Stylesheet'].includes(params.type) && !params.request.url.includes('worker')) pending.set(params.requestId, {url: params.request.url.split('?')[0], loaderId: params.loaderId});
    if (method === 'Network.loadingFailed' && !params.canceled && params.errorText !== 'net::ERR_ABORTED') errors.push(`${params.errorText} from ${pending.get(params.requestId)?.url}`);
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') pending.delete(params.requestId);
    if (method === 'Inspector.targetCrashed') errors.push('the tab crashed');
    if (method === 'Runtime.exceptionThrown') errors.push(`crashed: ${(params.exceptionDetails.exception?.description || params.exceptionDetails.text).split('\n')[0]}`);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'debug' && params.args[0]?.value === 'arcade-press') pressed = params.args[1].value;
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(`console error: ${params.args.map(arg => arg.value ?? arg.description ?? '').join(' ').slice(0, 200)}`);
    if (method === 'Network.responseReceived' && params.response.status >= 400) errors.push(`${params.response.status} from ${params.response.url.split('?')[0]}`);
    if (method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', {accept: false}).catch(() => {});
  });
  const run = async (method, ...args) => {
    const {result, exceptionDetails} = await send('Runtime.evaluate', {expression: `window.arcadeCheck?.${method}(${args.map(arg => JSON.stringify(arg)).join()})`, awaitPromise: true, returnByValue: true});
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const where = async () => (await send('Runtime.evaluate', {expression: 'location.href', returnByValue: true})).result.value;
  await Promise.all(['Page', 'Runtime', 'Network'].map(domain => send(`${domain}.enable`)));
  const [width, height] = SIZES[size];
  await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: size === 'phone'});
  await send('Emulation.setTouchEmulationEnabled', {enabled: size === 'phone'});
  await send('Emulation.setFocusEmulationEnabled', {enabled: true});
  await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
  const seed = signedIn ? `localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(session()))});localStorage.setItem('arcade.recent', ${JSON.stringify(JSON.stringify([{id: 'boxhead-rooms', at: Date.now()}, {id: 'mw2-maps', at: Date.now()}]))});` : '';
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `if (location.origin === ${JSON.stringify(base)}) {localStorage.clear();sessionStorage.clear();${seed}}\n(${helpers})()`});

  async function settle() {
    const deadline = performance.now() + PATIENCE;
    await sleep(60);
    while (performance.now() < deadline) {
      const quiet = performance.now() - lastEvent > (flags.live ? 400 : 200);
      if (quiet && loaded && (flags.live || !pending.size) && !(await run('busy').catch(() => true))) return true;
      await sleep(40);
    }
    return false;
  }
  async function until(ready) {
    for (const deadline = performance.now() + PATIENCE; performance.now() < deadline; await sleep(50)) if (await ready().catch(() => false)) return;
  }
  async function open(path) {
    errors = [];
    loaded = false;
    pending.clear();
    await send('Page.navigate', {url: base + path});
    return settle();
  }
  async function check(step, settled) {
    const at = await where();
    if (at.startsWith('chrome-error:')) problems.push(`${step}: the page failed to open`);
    if (!at.startsWith(base)) return at;
    const path = at.slice(base.length);
    if (!settled) problems.push(`${step}: still loading after ${PATIENCE / 1000} seconds`);
    let wrong = await run('problems');
    if (wrong.length) {
      // Look twice: something can still be on its way in.
      await sleep(1000);
      const again = await run('problems');
      wrong = wrong.filter(problem => again.includes(problem));
    }
    for (const problem of [...errors, ...wrong]) problems.push(`${step}: ${problem}`);
    if (flags.shots && !reached.has(path)) {
      const {data} = await send('Page.captureScreenshot', {captureBeyondViewport: true, clip: {x: 0, y: 0, width, height: Math.min(2600, (await send('Page.getLayoutMetrics')).cssContentSize.height), scale: 1}}).catch(() => ({}));
      if (data) await writeFile(join(flags.shots, `${name}${path.replace(/[^a-z0-9]+/gi, '-')}.png`), Buffer.from(data, 'base64'));
    }
    reached.add(path);
    return at;
  }
  async function click(kind, target, step, brief = false) {
    const find = () => run('point', kind, target, brief ? 3000 : PATIENCE / 2);
    let spot = await find();
    for (const deadline = performance.now() + PATIENCE / 2; spot && performance.now() < deadline;) {
      const before = String(spot);
      await sleep(80);
      spot = await find();
      if (Array.isArray(spot) && String(spot) === before) break;
    }
    if (!Array.isArray(spot)) {if (spot || !brief) problems.push(`${step}: ${spot ? 'something covers it' : 'it is gone'}`); return false;}
    errors = [];
    lastEvent = performance.now();
    pressed = null;
    const [x, y] = spot;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', {type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1});
    for (let tries = 0; pressed === null && tries < 50; tries += 1) await sleep(20);
    return pressed ? 'hit' : 'missed';
  }

  return {run, where, open, settle, until, check, click};
}

async function visit(chrome, base, visitor) {
  const found = {problems: [], reached: new Set()};
  const clicked = new Set();
  const opened = new Set(['/arcade']);
  const work = [{path: '/arcade'}];
  let busy = 0;

  // Desktop presses every button on every page. Phone presses each once per route, which is enough to test the layout.
  function add(path, targets, here, via) {
    const route = visitor.size === 'desktop' ? here.pathname + here.search : here.pathname;
    for (const target of targets) {
      const key = target.kind === 'link' ? `${target.href.startsWith('/account') ? '/account' : target.href} ${target.card}` : `${target.shared ? '' : route} ${target.label}`;
      if (clicked.has(key)) continue;
      clicked.add(key);
      work.push({path, target, via});
    }
  }

  async function targetsOn(tab) {
    const links = (await tab.run('links')).filter(link => !flags.live || link.href.startsWith('/arcade'));
    return [...links.map(link => ({kind: 'link', ...link})), ...(flags.live ? [] : await tab.run('controls')).map(control => ({kind: 'control', ...control}))];
  }

  async function look(tab, path) {
    await tab.open(path);
    // Look again after a moment, so nothing that arrives late is missed.
    await sleep(500);
    await tab.check(path, await tab.settle());
    const here = new URL(await tab.where());
    if (here.origin === base) add(path, await targetsOn(tab), here);
  }

  async function press(tab, path, target, via) {
    const step = [path, ...(via ? [via] : []), target].map((part, n) => (n ? `“${part.label.slice(0, 50)}”` : part)).join(' → ');
    let result = 'missed';
    // The page can move just as the click lands, so a miss starts the step again.
    for (let tries = 0; result === 'missed' && tries < 3; tries += 1) {
      await tab.open(path);
      if (via) {
        result = await tab.click(via.kind, via, step);
        if (!result || !await tab.settle()) return;
        if (result === 'missed') continue;
      }
      // A button a click reveals may be there only briefly, such as “Copied”.
      result = await tab.click(target.kind, target, step, Boolean(via));
      if (!result) return;
    }
    if (result === 'missed') {found.problems.push(`${step}: three clicks did not reach it`); return;}
    if (target.kind === 'link') await tab.until(async () => {const now = await tab.where(); return target.href.startsWith('/account') ? now.includes('/auth/v1/authorize') : /[?&]play=1/.test(target.href) || now.split('#')[0] === base + target.href;});
    if (target.starts) await tab.until(async () => /\/arcade\/(w|bo1\/web)\//.test(await tab.where()) || await tab.run('started'));
    const at = await tab.check(step, await tab.settle());
    const inside = at.startsWith(base);
    const landed = inside && at.slice(base.length).split('#')[0];
    const started = inside ? await tab.run('started') : /\/arcade\/(w|bo1\/web)\//.test(at) && 'a game';
    const opensBundle = target.starts && !inside && started;
    const report = problem => found.problems.push(`${step}: ${problem}`);
    if (target.card && started && !opensBundle && !target.label.startsWith('Continue ') && (SAME_GAME[started] || started) !== target.label) report(`started ${started} before the player chose it`);
    if (target.starts && !started) report('says Play but did not start');
    if (landed === '/arcade/kids' && !via && target.label.startsWith('Play ') && started !== target.label.slice(5)) report('did not start');
    if (target.kind === 'link') {
      if (target.href.startsWith('/account')) {if (!at.includes('/auth/v1/authorize')) report(`did not open sign-in, went to ${at}`);}
      else if (landed !== target.href && !opensBundle && !/[?&]play=1/.test(target.href)) report(`went to ${landed || at}, not ${target.href}`);
    }
    if (!inside) return;
    if (landed.startsWith('/arcade') && !/[?&]play=1/.test(landed) && !opened.has(landed)) {opened.add(landed); work.push({path: landed});}
    if (target.kind === 'control' && !via && landed === path) add(path, await targetsOn(tab), new URL(at), target);
  }

  await Promise.all(Array.from({length: TABS}, async () => {
    const tab = await openTab(chrome, base, visitor, found);
    while ((work.length || busy) && performance.now() - began < TIME_LIMIT) {
      const next = work.shift();
      if (!next) {await sleep(50); continue;}
      busy += 1;
      try {await (next.target ? press(tab, next.path, next.target, next.via) : look(tab, next.path));}
      catch (err) {found.problems.push(`${next.path} → “${next.target?.label || ''}”: ${err.message.split('\n')[0]}`);}
      busy -= 1;
    }
  }));
  if (work.length) found.problems.push(`ran out of time after ${TIME_LIMIT / 60_000} minutes with ${work.length} clicks left`);
  return {name: visitor.name, problems: [...new Set(found.problems)].sort(), reached: [...found.reached].sort(), clicks: clicked.size};
}

const began = performance.now();
if (flags.shots) await mkdir(flags.shots, {recursive: true});
const servers = [];
let base = flags.live?.replace(/\/$/, '');
if (!base) {
  if (!existsSync(join(DIST, 'index.html'))) throw new Error('Run npm run build first.');
  servers.push(await listen((req, res) => api(req, res).catch(err => res.writeHead(500).end(String(err)))));
  servers.push(await listen(pages(servers[0].origin)));
  base = servers[1].origin;
}
const chrome = await openChrome();
let failed = false;
try {
  for (const result of await Promise.all(VISITORS.map(visitor => visit(chrome, base, visitor)))) {
    console.log(`\n${result.name}: ${result.reached.length} pages, ${result.clicks} clicks, ${result.problems.length} problems`);
    console.log(`  ${result.reached.join('\n  ')}`);
    for (const problem of result.problems) console.log(`  ✗ ${problem}`);
    failed ||= result.problems.length > 0;
  }
  if (unknown.size) {failed = true; console.log(`\nAdd a made-up reply in e2e/arcade-pages-api.mjs for:\n  ${[...unknown].sort().join('\n  ')}`);}
  console.log(`\n${failed ? 'Failed' : 'Passed'} in ${Math.round((performance.now() - began) / 1000)} s`);
} finally {
  await chrome.close();
  for (const {server} of servers) {server.closeAllConnections(); server.close();}
}
process.exitCode = failed ? 1 : 0;
