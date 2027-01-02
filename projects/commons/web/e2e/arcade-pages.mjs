// Opens every arcade page in Chrome and clicks its links, cards and buttons.
//   node e2e/arcade-pages.mjs                                    made-up data, signed out and signed in
//   node e2e/arcade-pages.mjs --visitor desktop-signed-in --shard 1/3   one shard, as CI runs
//   node e2e/arcade-pages.mjs --smoke                            the main pages and a few clicks on each, as the merge queue runs
//   node e2e/arcade-pages.mjs --live https://cozycommons.dev     the live site, signed out, links only
import {mkdir, writeFile} from 'node:fs/promises';
import {availableParallelism} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {USER, reply, session} from './arcade-pages-api.mjs';
import {ensureBuild, listen, openChrome, servePages} from './chrome.mjs';

const {values: flags} = parseArgs({options: {live: {type: 'string'}, shots: {type: 'string'}, chrome: {type: 'string'}, visitor: {type: 'string'}, shard: {type: 'string'}, smoke: {type: 'boolean'}, build: {type: 'boolean'}}});
const PATIENCE = 20_000;
const TIME_LIMIT = 10 * 60_000;
const SIZES = {desktop: [1280, 900], phone: [390, 844]};
const EVERYONE = Object.keys(SIZES).flatMap(size => (flags.live ? [false] : [false, true]).map(signedIn => ({name: `${size}-${signedIn ? 'signed-in' : 'signed-out'}`, size, signedIn})));
// The pages a smoke run opens. It fails if one of them has nothing left to press.
const SMOKE = {
  'desktop-signed-out': ['/arcade', '/arcade/kids', '/arcade/profile', '/arcade/saves'],
  'desktop-signed-in': ['/arcade', '/arcade/kids', '/arcade/profile', '/arcade/saves', '/arcade/bo1', '/arcade/mw2', '/arcade/halo', '/arcade/openbf', '/arcade/h1', '/arcade/minecraft'],
};
if (flags.smoke && (flags.live || flags.visitor || flags.shard)) throw new Error('--smoke chooses its own visitors, so it does not combine with --live, --visitor or --shard.');
const VISITORS = EVERYONE.filter(({name}) => (flags.smoke ? SMOKE[name] : !flags.visitor || name === flags.visitor));
if (!VISITORS.length) throw new Error(`--visitor must be one of ${EVERYONE.map(({name}) => name).join(', ')}.`);
function parseShard(raw) {
  if (!raw) return null;
  const match = /^(\d+)\/(\d+)$/.exec(raw);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!match || total < 1 || index < 1 || index > total) throw new Error(`--shard must be i/n with 1 <= i <= n (got ${raw}).`);
  return {index: index - 1, total, label: raw};
}
const SHARD = parseShard(flags.shard);
function inShard(key) {
  if (!SHARD) return true;
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return (hash >>> 0) % SHARD.total === SHARD.index;
}
// Roughly how many steps each known page takes signed in and signed out on a desktop, and signed in on a phone, so
// shards can split them evenly. An old number here only makes one shard slower. A page that is missing or 0 goes to
// whichever shard finds it, so nothing is skipped.
const PAGES = {
  '/arcade/profile': [42, 2, 42], '/arcade/bo1': [33, 1, 33], '/arcade?game=boxhead-rooms': [32, 21, 32],
  '/arcade/openbf': [79, 1, 79], '/arcade/profile/bo': [30, 0, 30], '/arcade/bo1/zm-bo1234': [29, 0, 29],
  '/arcade?game=practice': [27, 28, 26], '/arcade?game=boxhead-2play': [25, 21, 1], '/arcade?game=boxhead-halloween': [23, 21, 1],
  '/arcade?game=boxhead-more-rooms': [23, 21, 1], '/arcade?game=boxhead-zombie-wars': [23, 21, 1], '/arcade/halo': [21, 1, 21],
  '/arcade/saves': [21, 1, 21], '/arcade/minecraft': [20, 6, 20], '/arcade?game=rstris': [19, 17, 18],
  '/arcade/kids': [14, 15, 14], '/arcade/launcher': [14, 14, 14], '/arcade?game=sprint': [13, 0, 1],
  '/arcade?game=bejeweled-2': [12, 12, 4], '/arcade?game=bejeweled-blitz': [12, 12, 1],
  '/arcade?game=bejeweled-twist': [12, 12, 1], '/arcade?game=armor-mayhem': [9, 9, 1], '/arcade?game=plants-vs-zombies': [9, 9, 1],
  '/arcade?game=strike-force-heroes-2': [9, 9, 1], '/arcade?show=worlds': [8, 7, 1], '/arcade?game=bejeweled': [7, 7, 7],
  '/arcade?show=friends': [7, 7, 1], '/arcade?show=kids': [7, 7, 1], '/arcade?show=pc': [7, 7, 1], '/arcade?show=play': [7, 7, 1],
  '/arcade/h1/h1-ann123': [6, 0, 6], '/arcade/halo/blood-bo1234': [6, 0, 6], '/arcade/mw2': [210, 1, 210],
  '/arcade/mw2/mw2-bo1234': [155, 1, 155],
  '/arcade/openbf/tat2-bo1234': [14, 0, 14], '/arcade?game=boxhead': [5, 11, 5], '/arcade?game=battle-practice': [4, 3, 1],
  '/arcade/h1': [3, 1, 3], '/arcade?game=handheld': [2, 0, 2], '/arcade?game=pokemon-gen1': [2, 0, 2],
};
// A tab spends most of each step waiting for its page to go quiet, so there can be more tabs than cores: nine tabs keep
// four cores about 70% busy.
const TABS = Math.min(9, Math.max(1, Math.floor(2.25 * availableParallelism() / VISITORS.length)));
// Tetris Friends opens on its own mode menu, under the name its package gives it.
const SAME_GAME = {'Blocks and Friends': 'Tetris Friends'};

const unknown = new Set();
async function api(req, res) {
  const url = new URL(req.url, 'http://api');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const send = (status, type, body) => res.writeHead(status, {'Content-Type': type, 'Access-Control-Allow-Origin': base, 'Access-Control-Allow-Headers': '*, Authorization', 'Access-Control-Allow-Methods': '*'}).end(body);
  const json = value => send(200, 'application/json', JSON.stringify(value));
  if (req.method === 'OPTIONS') return send(204, 'text/plain');
  if (url.pathname === '/favicon.ico') return send(204, 'image/x-icon');
  if (req.method === 'GET' && url.pathname === '/health') return json({status: 'ok', git_sha: 'unknown', uptime_seconds: 60});
  if (url.pathname === '/fridge/library') return json({items: []});
  if (url.pathname.startsWith('/art/')) return send(200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#36648b"/></svg>');
  if (/^\/arcade\/(frame|w\/|(bo1|mw2|openbf)\/web)/.test(url.pathname)) return send(200, 'text/html', '<!doctype html><title>Made-up game</title><p>Game</p>');
  if (url.pathname.startsWith('/auth/v1/authorize')) return send(200, 'text/html', '<!doctype html><title>Made-up sign-in</title>');
  if (url.pathname.startsWith('/auth/v1/')) return json(url.pathname.endsWith('/user') ? USER : {});
  if (url.pathname === '/account') return json({user_id: USER.id, display_name: 'Ann Example', avatar_url: null, email: USER.email});
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  const answer = url.pathname.startsWith('/arcade/') ? reply(req.method, url.pathname.slice(8), url.searchParams, body, `http://${req.headers.host}`) : null;
  if (!answer) unknown.add(`${req.method} ${url.pathname}`);
  if (answer instanceof Uint8Array) return send(200, 'application/octet-stream', answer);
  return json(answer || {});
}

// Runs inside the page.
function helpers() {
  const seen = element => element.checkVisibility({opacityProperty: true, visibilityProperty: true}) && element.getClientRects().length > 0;
  const name = element => (element.getAttribute('aria-label') || element.innerText || element.title || '').trim().replace(/\s+/g, ' ');
  const canvas = Object.assign(document.createElement('canvas'), {width: 1, height: 1}).getContext('2d', {willReadFrequently: true});
  const colors = new Map();
  const rgba = color => {
    if (!colors.has(color)) {
      canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1);
      colors.set(color, [...canvas.getImageData(0, 0, 1, 1).data]);
    }
    return colors.get(color);
  };
  const light = ([r, g, b]) => [r, g, b].map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  // The best contrast the text has against anything painted behind it, or null over a picture.
  const contrast = element => {
    const text = light(rgba(getComputedStyle(element).color));
    const behind = [];
    for (let at = element; at; at = at.parentElement) {
      const {backgroundColor, backgroundImage} = getComputedStyle(at);
      if (backgroundImage.includes('url(')) return null;
      const layers = [backgroundColor, ...(backgroundImage.match(/(?:rgba?|color|oklch|oklab|hsla?)\([^()]*\)/g) || [])].map(rgba);
      behind.push(...layers.filter(color => color[3] > 60));
      if (layers.some(color => color[3] > 250)) break;
    }
    return Math.max(0, ...behind.map(light).map(back => (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05)));
  };
  const CONTROLS = 'button:not([disabled]),[role=tab]:not([data-disabled]),[role=radio]:not([data-disabled]),summary';
  // A full-width phone drawer covers the page behind it until closed, so only controls inside it are interactive.
  const activeScope = () => [...document.querySelectorAll('.arcade-drawer')].findLast(d => seen(d) && d.getBoundingClientRect().width >= innerWidth - 1) || document;
  let aim = null;
  addEventListener('pointerdown', ({target}) => console.debug('arcade-press', Boolean(aim?.contains(target) || target.contains(aim) || target.closest('label')?.contains(aim))), true);
  // A page that moves between the press and the release gets no click, so a link counts only once it has one.
  addEventListener('click', ({target}) => {if (aim?.contains(target)) console.debug('arcade-click');}, true);
  // The Kids page turns from night to day at 6, which would swap its sun button halfway through.
  Date.prototype.getHours = () => 12;
  let changed = performance.now();
  new MutationObserver(() => {changed = performance.now();}).observe(document, {childList: true, subtree: true});
  window.arcadeCheck = {
    links: () => {
      const scope = activeScope();
      return [...document.querySelectorAll('a[href]')].map((a, n) => ({n, label: name(a), href: a.origin === location.origin && !a.target ? a.pathname + a.search : null, card: a.matches('.home-card-link, .home-play'), shown: seen(a) && scope.contains(a),
        shared: Boolean(a.closest('header')), starts: a.matches('.home-card-link') && a.closest('.home-card').querySelector('.home-card-foot > span').textContent === 'Play'}))
        .filter(link => link.shown && /^\/(arcade|account\?next=)/.test(link.href || ''));
    },
    controls: () => {
      const scope = activeScope();
      return [...document.querySelectorAll(CONTROLS)].map((b, n) => ({n, label: name(b), shown: seen(b) && scope.contains(b), shared: Boolean(b.closest('header'))}))
        // Full screen would take over the window every tab shares.
        .filter(b => b.shown && b.label !== 'Fullscreen');
    },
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
    // Reading the page's text is slow, so it waits out the last change before it looks.
    async busy(quietMs) {
      const changing = () => performance.now() - changed < quietMs;
      if (changing()) await new Promise(resolve => setTimeout(resolve, quietMs - (performance.now() - changed)));
      if (changing() || this.unfinished()) return true;
      await new Promise(resolve => requestIdleCallback(resolve, {timeout: 500}));
      return changing() || this.unfinished();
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
  let clicked = false;
  const pending = new Map();
  const {send} = await chrome.tab(({method, params}) => {
    if (method.startsWith('Network.')) lastEvent = performance.now();
    if (method === 'Page.loadEventFired') loaded = true;
    if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      loaded = false;
      // Chrome never says how the last page's unfinished requests ended.
      for (const [id, {loaderId}] of pending) if (loaderId !== params.frame.loaderId) pending.delete(id);
    }
    if (method === 'Network.requestWillBeSent' && ['Document', 'Image', 'Fetch', 'XHR', 'Script', 'Stylesheet'].includes(params.type) && !params.request.url.includes('worker')) pending.set(params.requestId, {url: params.request.url.split('?')[0], loaderId: params.loaderId});
    if (method === 'Network.loadingFailed' && !params.canceled && params.errorText !== 'net::ERR_ABORTED') errors.push(`${params.errorText} from ${pending.get(params.requestId)?.url}`);
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') pending.delete(params.requestId);
    if (method === 'Inspector.targetCrashed') errors.push('the tab crashed');
    if (method === 'Runtime.exceptionThrown') errors.push(`crashed: ${(params.exceptionDetails.exception?.description || params.exceptionDetails.text).split('\n')[0]}`);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'debug' && params.args[0]?.value === 'arcade-press') pressed = params.args[1].value;
    if (method === 'Runtime.consoleAPICalled' && params.type === 'debug' && params.args[0]?.value === 'arcade-click') clicked = true;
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

  // With "toPress" the page only has to be ready for a click, which checks its own target. What the click does gets the full wait.
  async function settle(toPress = false) {
    const deadline = performance.now() + PATIENCE;
    const [network, page] = flags.live ? [400, 350] : toPress ? [80, 100] : [200, 250];
    const quiet = () => loaded && (flags.live || !pending.size) && performance.now() - lastEvent > network;
    while (performance.now() < deadline) {
      if (quiet() && await run('busy', page).catch(() => true) === false && quiet()) return true;
      await sleep(20);
    }
    return false;
  }
  async function until(ready) {
    for (const deadline = performance.now() + PATIENCE; performance.now() < deadline; await sleep(50)) if (await ready().catch(() => false)) return;
  }
  async function open(path, toPress = false) {
    errors = [];
    loaded = false;
    pending.clear();
    await send('Page.navigate', {url: base + path});
    return settle(toPress);
  }
  async function check(step, settled) {
    const at = await where();
    if (at.startsWith('chrome-error:')) problems.push(`${step}: the page failed to open`);
    if (!at.startsWith(base)) return at;
    const path = at.slice(base.length);
    if (!settled) problems.push(`${step}: still loading after ${PATIENCE / 1000} seconds`);
    let wrong = await run('problems');
    // Look again for a second: something can still be on its way in.
    for (let looks = 0; wrong.length && looks < 5; looks += 1) {
      await sleep(200);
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
      await sleep(40);
      spot = await find();
      if (Array.isArray(spot) && String(spot) === before) break;
    }
    if (spot === 'covered' && brief) return 'covered';
    if (!Array.isArray(spot)) {if (spot || !brief) problems.push(`${step}: ${spot ? 'something covers it' : 'it is gone'}`); return false;}
    errors = [];
    pressed = null;
    clicked = false;
    const [x, y] = spot;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', {type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1});
    const waiting = () => pressed === null || (pressed && kind === 'link' && !clicked);
    for (let tries = 0; waiting() && tries < 50; tries += 1) await sleep(20);
    // The quiet wait starts once the press has landed, so an error that follows it is still caught.
    lastEvent = performance.now();
    return pressed && (kind !== 'link' || clicked) ? 'hit' : 'missed';
  }

  return {run, where, open, settle, until, check, click};
}

// What a smoke run presses: the site header and one card of each kind on /arcade, one button on every other page.
function sample(path, targets) {
  const own = targets.filter(target => !target.shared);
  if (path !== '/arcade') return [own.find(({kind, label}) => kind === 'control' && (path !== '/arcade/kids' || label.startsWith('Play '))) || own.find(({kind}) => kind === 'control' || kind === 'link')].filter(Boolean);
  const cards = [own.find(target => target.card && target.starts), own.find(target => target.card && !target.starts)];
  return cards.every(Boolean) ? [...cards, ...targets.filter(target => target.shared)] : [];
}

// This shard's part of the known pages: the longest ones first, each to the shard with the least to do.
function share({size, signedIn}) {
  const column = !signedIn ? 1 : size === 'phone' ? 2 : 0;
  const groups = new Map();
  for (const [path, steps] of Object.entries(PAGES)) {
    if (!steps[column]) continue;
    // Phone presses each button once per route, so splitting one route's pages would repeat its buttons.
    const name = size === 'phone' ? path.split('?')[0] : path;
    const group = groups.get(name) || {name, steps: 0, paths: []};
    group.steps += steps[column];
    group.paths.push(path);
    groups.set(name, group);
  }
  const shards = Array.from({length: SHARD.total}, () => ({steps: 0, paths: []}));
  for (const {steps, paths} of [...groups.values()].sort((a, b) => b.steps - a.steps || (a.name < b.name ? -1 : 1))) {
    const least = shards.reduce((best, shard) => (shard.steps < best.steps ? shard : best));
    least.steps += steps;
    least.paths.push(...paths);
  }
  return {mine: shards[SHARD.index].paths, all: shards.flatMap(({paths}) => paths)};
}

const isPage = path => path.startsWith('/arcade') && !/[?&]play=1/.test(path);

async function visit(chrome, base, visitor) {
  const found = {problems: [], reached: new Set()};
  const clicked = new Set();
  // A drawer can cover a button that another button shows in the clear, so a covered button is tried each way it
  // appears. It stays a problem until one of them presses it.
  const otherWays = new Map();
  const covered = new Map();
  const retrying = new Set();
  let clicks = 0;
  const known = SHARD ? share(visitor) : {mine: [], all: []};
  const pages = flags.smoke ? SMOKE[visitor.name] : ['/arcade'];
  const opened = new Set([...pages, ...known.all]);
  const work = pages.map(path => ({path}));
  let busy = 0;

  // Desktop presses every button on every page. Phone presses each once per route, which is enough to test the layout.
  function add(path, targets, here, via) {
    const route = visitor.size === 'desktop' ? here.pathname + here.search : here.pathname;
    for (const target of targets) {
      const key = target.kind === 'link' ? `${target.href.startsWith('/account') ? '/account' : target.href} ${target.card}` : `${target.shared ? '' : route} ${target.label}`;
      if (clicked.has(key)) {
        if (via) otherWays.set(key, [...(otherWays.get(key) || []), {path, target, via, key}]);
        if (covered.has(key) && !retrying.has(key)) tryAnotherWay(key);
        continue;
      }
      clicked.add(key);
      // Every shard opens /arcade and sees the same targets there, so they split those by name. A shard presses
      // everything on any other page it opens, because no other shard opens it.
      if (path === '/arcade' && !via && !inShard(key)) continue;
      clicks += 1;
      work.push({path, target, via, key});
    }
  }

  function tryAnotherWay(key) {
    const other = otherWays.get(key)?.shift();
    if (other) {retrying.add(key); work.push(other);} else retrying.delete(key);
  }

  async function targetsOn(tab) {
    const links = (await tab.run('links')).filter(link => !flags.live || link.href.startsWith('/arcade'));
    return [...links.map(link => ({kind: 'link', ...link})), ...(flags.live ? [] : await tab.run('controls')).map(control => ({kind: 'control', ...control}))];
  }

  async function look(tab, path) {
    const settled = await tab.open(path);
    // Local replies are tracked through completion. Live pages can still have outstanding requests.
    if (flags.live || !settled) await sleep(500);
    await tab.check(path, await tab.settle());
    const here = new URL(await tab.where());
    if (here.origin !== base) return;
    const targets = await targetsOn(tab);
    if (flags.smoke) {
      if (here.pathname !== path) found.problems.push(`${path}: went to ${here.pathname}`);
      const chosen = sample(path, targets);
      if (!chosen.length) found.problems.push(`${path}: has nothing for a smoke run to press`);
      add(path, chosen, here);
      return;
    }
    add(path, targets, here);
    // These wait for /arcade, so that no shard presses what it shares with other pages twice.
    if (path === '/arcade') work.push(...known.mine.map(page => ({path: page})));
  }

  // The page can move just as the click lands, so a miss starts the step again.
  async function reach(tab, {path, target, via}, step) {
    for (let tries = 0; tries < 3; tries += 1) {
      await tab.open(path, true);
      if (via) {
        const shown = await tab.click(via.kind, via, step);
        if (!shown || !await tab.settle()) return null;
        if (shown === 'missed') continue;
      }
      // A button a click reveals may be there only briefly, such as “Copied”.
      const result = await tab.click(target.kind, target, step, Boolean(via));
      if (result !== 'missed') return result;
    }
    return 'missed';
  }

  async function press(tab, item) {
    const {path, target, via, key} = item;
    const step = [path, ...(via ? [via] : []), target].map((part, n) => (n ? `“${part.label.slice(0, 50)}”` : part)).join(' → ');
    const result = await reach(tab, item, step);
    if (result === 'hit') {covered.delete(key); retrying.delete(key);}
    else {
      if (result === 'covered' && !covered.has(key)) covered.set(key, `${step}: something covers it`);
      if (covered.has(key)) tryAnotherWay(key);
      if (result === 'missed') found.problems.push(`${step}: three clicks did not reach it`);
      return;
    }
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
    if (flags.smoke) return;
    if (isPage(landed) && !opened.has(landed)) {opened.add(landed); work.push({path: landed});}
    if (target.kind === 'control' && !via && landed === path) add(path, await targetsOn(tab), new URL(at), target);
  }

  await Promise.all(Array.from({length: TABS}, async () => {
    const tab = await openTab(chrome, base, visitor, found);
    while ((work.length || busy) && performance.now() - began < TIME_LIMIT) {
      const next = work.shift();
      if (!next) {await sleep(50); continue;}
      busy += 1;
      try {await (next.target ? press(tab, next) : look(tab, next.path));}
      catch (err) {found.problems.push(`${next.path} → “${next.target?.label || ''}”: ${err.message.split('\n')[0]}`);}
      busy -= 1;
    }
  }));
  found.problems.push(...covered.values());
  if (work.length) found.problems.push(`ran out of time after ${TIME_LIMIT / 60_000} minutes with ${work.length} clicks left`);
  return {name: SHARD ? `${visitor.name} (shard ${SHARD.label})` : visitor.name, problems: [...new Set(found.problems)].sort(), reached: [...found.reached].sort(), clicks};
}

const began = performance.now();
if (flags.shots) await mkdir(flags.shots, {recursive: true});
const servers = [];
let base = flags.live?.replace(/\/$/, '');
if (!base) {
  ensureBuild({rebuild: Boolean(flags.build)});
  servers.push(await listen((req, res) => api(req, res).catch(err => res.writeHead(500).end(String(err)))));
  servers.push(await listen(servePages(servers[0].origin)));
  base = servers[1].origin;
}
const chrome = await openChrome(flags.chrome);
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
