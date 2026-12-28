#!/usr/bin/env node
/**
 * Cold no-cache real-browser canary for Cozy Arcade Kids (https://cozycommons.dev/arcade/kids).
 *
 * Uses zero third-party dependencies (Node 20+ built-in WebSocket + Chrome DevTools Protocol) so it
 * can run directly from ~/Library/Application Support/Cozy Commons/Arcade Watch via launchd.
 *
 * Usage:
 *   node scripts/arcade-browser-canary.mjs [--dry-run] [--json] [--game "Play Bath Time"] [--shots <dir>]
 *   node scripts/arcade-browser-canary.mjs --print-launchd
 */
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, lstatSync, readFileSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = dirname(SCRIPT);
export const SITE = 'https://cozycommons.dev';
export const ONLINE = 'https://www.gstatic.com/generate_204';
export const NTFY = 'https://ntfy.sh/';
export const CONFIG = join(homedir(), '.config', 'cozy-commons');
export const STATE = join(homedir(), '.local', 'state', 'cozy-commons', 'arcade-browser-canary.json');
export const DEFAULT_SHOTS = join(homedir(), '.local', 'state', 'cozy-commons', 'canary-shots');
export const INTERVAL = 1800; // 30 minutes
const MAX_SHOTS = 20;
const RUN_TIMEOUT_MS = 180_000;
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export function scrub(text) {
  return String(text || '')
    .replace(/\/arcade\/w\/[^/\s?#]+/g, '/arcade/w/<ticket>')
    .replace(/cct_[A-Za-z0-9_-]+/g, 'cct_<redacted>')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer <redacted>')
    .replace(/(token|code|ticket|key)=[^&\s#]+/gi, '$1=<redacted>');
}

export function decide(state, checks, now) {
  const active = new Set(state.active || []);
  if (checks.connectivity?.status !== 'ok' || Math.floor(Date.now() / 1000) - now >= INTERVAL) {
    delete state.pending;
    return ['unknown', null];
  }
  const failed = new Set(Object.entries(checks).filter(([, r]) => r.status === 'failed').map(([k]) => k));
  const missing = new Set(Object.entries(checks).filter(([, r]) => r.status === 'not covered').map(([k]) => k));
  const consecutive = now - (state.at || 0) >= 0 && now - (state.at || 0) < 2 * INTERVAL;
  const confirmed = consecutive ? new Set([...failed].filter((k) => (state.pending || []).includes(k))) : new Set();
  state.at = now;
  state.pending = [...failed].sort();
  if (confirmed.size > 0 && (active.size === 0 || now - (state.sent || 0) >= 3600)) {
    const reasons = [...confirmed].sort().map((name) => {
      const r = checks[name];
      return [name, r.game, r.error].filter(Boolean).join(' ');
    });
    return ['failed', 'Arcade browser canary: ' + reasons.join(', ')];
  }
  if (active.size > 0 && failed.size === 0 && ![...active].some((k) => missing.has(k))) {
    return ['ok', 'Arcade browser canary recovered: cold browser checks passed'];
  }
  if (failed.size > 0) return ['failed', null];
  return [[...active].some((k) => missing.has(k)) ? 'unknown' : 'ok', null];
}

export function printLaunchd(scriptPath = SCRIPT, nodePath = process.execPath) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    '\t<string>dev.cozycommons.arcade-browser-canary</string>',
    '\t<key>Nice</key>',
    '\t<integer>10</integer>',
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    `\t\t<string>${esc(nodePath)}</string>`,
    `\t\t<string>${esc(scriptPath)}</string>`,
    '\t\t<string>--json</string>',
    '\t</array>',
    '\t<key>StartInterval</key>',
    `\t<integer>${INTERVAL}</integer>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function readPrivateTopic(configDir = CONFIG) {
  const file = join(configDir, 'arcade-watch.topic');
  const info = lstatSync(file);
  if (!info.isFile() || (info.mode & 0o777) !== 0o600 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('expected private topic file');
  }
  const topic = readFileSync(file, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw new Error('invalid topic');
  return topic;
}

async function checkOnline(url = ONLINE) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {method: 'GET', redirect: 'manual', signal: ctrl.signal});
    return res.status === 204;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function notify(message, {configDir = CONFIG, ntfyUrl = NTFY} = {}) {
  const topic = readPrivateTopic(configDir);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(ntfyUrl, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({topic, message}),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (body?.event !== 'message') throw new Error('publish rejected');
  } finally {
    clearTimeout(timer);
  }
}

function getTesterSignInUrl(nextPath = '/arcade/kids') {
  const helper = existsSync(join(HERE, 'cozy-tester.py'))
    ? join(HERE, 'cozy-tester.py')
    : resolve(HERE, '..', 'scripts', 'cozy-tester.py');
  const out = execFileSync('/usr/bin/python3', [helper, '--target', 'commons', '--next', nextPath], {
    encoding: 'utf8',
    timeout: 20_000,
  }).trim();
  const url = out.split(/\s+/).find((tok) => tok.startsWith('https://'));
  if (!url) throw new Error('could not mint tester sign-in URL');
  return url;
}

async function pruneShots(dir) {
  try {
    const names = (await readdir(dir)).filter((n) => n.endsWith('.png')).sort();
    for (const old of names.slice(0, Math.max(0, names.length - MAX_SHOTS))) {
      await unlink(join(dir, old)).catch(() => {});
    }
  } catch {
    // Ignore missing directory.
  }
}

async function launchChrome() {
  const bin = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!bin) throw new Error('Chrome not found');
  const profile = await mkdtemp(join(tmpdir(), 'cozy-canary-'));
  const proc = spawn(bin, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--mute-audio',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    'about:blank',
  ], {stdio: ['ignore', 'pipe', 'pipe']});
  const wsUrl = await new Promise((resolveUrl, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error('Chrome startup timed out')), 15_000);
    proc.stderr.on('data', (chunk) => {
      log += chunk;
      const found = /ws:\/\/\S+/.exec(log);
      if (found) { clearTimeout(timer); resolveUrl(found[0]); }
    });
    proc.once('error', (err) => { clearTimeout(timer); reject(err); });
    proc.once('exit', () => { clearTimeout(timer); reject(new Error('Chrome exited early')); });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nextId = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = ({data}) => {
    const msg = JSON.parse(data);
    if (msg.id) {
      const call = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) call?.reject(new Error(msg.error.message));
      else call?.resolve(msg.result);
    } else {
      for (const fn of listeners) fn(msg);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolveCall, reject) => {
    const id = ++nextId;
    pending.set(id, {resolve: resolveCall, reject});
    ws.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
  });
  const close = async () => {
    try { ws.close(); } catch {}
    proc.kill('SIGTERM');
    await sleep(300);
    await rm(profile, {recursive: true, force: true}).catch(() => {});
  };
  return {send, listeners, close};
}

async function openTab(chrome, {viewport = [390, 844], mobile = true} = {}) {
  const {targetId} = await chrome.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await chrome.send('Target.attachToTarget', {targetId, flatten: true});
  const childSessions = new Set();
  const reqUrls = new Map();
  const errors = {csp: [], http: [], net: [], exc: [], console: []};

  const wire = async (sid) => {
    await chrome.send('Runtime.enable', {}, sid).catch(() => {});
    await chrome.send('Log.enable', {}, sid).catch(() => {});
    await chrome.send('Network.enable', {}, sid).catch(() => {});
    await chrome.send('Network.setCacheDisabled', {cacheDisabled: true}, sid).catch(() => {});
    // Keep synthetic canary runs out of real player Perf SLOs and prevent duplicate paging.
    await chrome.send('Network.setBlockedURLs', {urls: ['*perf-ingest.cozycommons.dev*']}, sid).catch(() => {});
    await chrome.send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, sid).catch(() => {});
  };

  const handler = (msg) => {
    const sid = msg.sessionId;
    if (sid !== sessionId && !childSessions.has(sid)) return;
    if (msg.method === 'Target.attachedToTarget') {
      childSessions.add(msg.params.sessionId);
      void wire(msg.params.sessionId);
      return;
    }
    if (msg.method === 'Target.detachedFromTarget') {
      childSessions.delete(msg.params.sessionId);
      return;
    }
    if (msg.method === 'Log.entryAdded') {
      const {level, text} = msg.params.entry || {};
      const clean = scrub(text);
      if (level === 'error'
        && !clean.includes('perf-ingest')
        && !clean.includes('ERR_BLOCKED_BY_CLIENT')
        && !clean.includes('Blocked autofocusing')
        && !clean.includes('screen-wake-lock')) {
        if (/Content Security Policy|frame-ancestors/i.test(clean)) errors.csp.push(clean.slice(0, 180));
        else errors.console.push(clean.slice(0, 180));
      }
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = scrub((msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' '));
      if (!text.includes('perf-ingest') && !text.includes('ERR_BLOCKED_BY_CLIENT')) errors.console.push(text.slice(0, 180));
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.exc.push(scrub(d?.exception?.description || d?.text || 'exception').slice(0, 180));
    }
    if (msg.method === 'Network.requestWillBeSent') {
      reqUrls.set(msg.params.requestId, msg.params.request.url);
    }
    if (msg.method === 'Network.responseReceived') {
      const {status, url} = msg.params.response;
      if (status >= 400 && !url.includes('perf-ingest.cozycommons.dev')) errors.http.push(`${status} ${scrub(url).slice(0, 120)}`);
    }
    if (msg.method === 'Network.loadingFailed') {
      const {requestId, errorText, canceled} = msg.params;
      const url = reqUrls.get(requestId) || '';
      if (!canceled && errorText && errorText !== 'net::ERR_BLOCKED_BY_CLIENT' && errorText !== 'net::ERR_ABORTED' && !url.includes('perf-ingest.cozycommons.dev')) {
        errors.net.push(`${errorText} ${scrub(url).slice(0, 120)}`);
      }
    }
  };
  chrome.listeners.push(handler);

  await chrome.send('Page.enable', {}, sessionId);
  await chrome.send('Emulation.setDeviceMetricsOverride', {width: viewport[0], height: viewport[1], deviceScaleFactor: 2, mobile}, sessionId);
  await wire(sessionId);

  const js = async (expr) => {
    const r = await chrome.send('Runtime.evaluate', {expression: expr, returnByValue: true, awaitPromise: true}, sessionId);
    if (r.exceptionDetails) throw new Error(scrub(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  };
  const resetErrors = () => { for (const k of Object.keys(errors)) errors[k].length = 0; };
  const shot = async (shotsDir, name) => {
    if (!shotsDir) return null;
    await mkdir(shotsDir, {recursive: true});
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = join(shotsDir, `${stamp}-${name}.png`);
    const {data} = await chrome.send('Page.captureScreenshot', {format: 'png'}, sessionId);
    await writeFile(out, Buffer.from(data, 'base64'));
    await pruneShots(shotsDir);
    return out;
  };
  const until = async (expr, label, limitMs = 20_000) => {
    for (const end = Date.now() + limitMs; Date.now() < end; await sleep(150)) {
      const val = await js(expr).catch(() => false);
      if (val) return val;
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const closeTab = async () => {
    const idx = chrome.listeners.indexOf(handler);
    if (idx >= 0) chrome.listeners.splice(idx, 1);
    await chrome.send('Target.closeTarget', {targetId}).catch(() => {});
  };
  return {sessionId, errors, resetErrors, js, shot, until, closeTab};
}

function summarizeErrors(errors) {
  const parts = [];
  if (errors.csp.length) parts.push(`CSP(${errors.csp.length})`);
  if (errors.http.length) parts.push(`HTTP(${errors.http.length})`);
  if (errors.net.length) parts.push(`net(${errors.net.length})`);
  if (errors.exc.length) parts.push(`exc(${errors.exc.length})`);
  if (errors.console.length) parts.push(`console(${errors.console.length})`);
  return parts.join(', ');
}

async function launchAndVerifyGame(chrome, tab, label, {shotsDir, allowActiveProgress = false, requireExit = true} = {}) {
  tab.resetErrors();
  const t0 = Date.now();
  const clicked = await tab.js(`(() => {
    const btn = [...document.querySelectorAll('.kids-launcher button[aria-label^="Play "]')]
      .find(b => b.getAttribute('aria-label')?.trim() === ${JSON.stringify(label)});
    if (!btn) return false;
    btn.scrollIntoView({block: 'center', inline: 'center'});
    btn.click();
    return true;
  })()`);
  if (!clicked) throw new Error('game button missing on shelf');

  let ready = false;
  let sawProgress = false;
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(150)) {
    const state = await tab.js(`(() => {
      const frame = Boolean(document.querySelector('iframe.kids-frame'));
      const load = document.querySelector('.kids-stage .cozy-load');
      const failed = Boolean(document.querySelector('.kids-stage .cozy-load.is-failed, .kids-stage .kids-incident, .kids-retry, .kids-notice .kids-incident'));
      const bar = document.querySelector('.kids-stage [role="progressbar"]');
      const pct = bar ? Number(bar.getAttribute('aria-valuenow') || 0) : 0;
      return {frame, hasLoad: Boolean(load), failed, pct};
    })()`);
    if (state.pct >= 6) sawProgress = true;
    if (state.failed) {
      await tab.shot(shotsDir, `fail-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
      const errs = summarizeErrors(tab.errors);
      throw new Error(errs ? `failure screen (${errs})` : 'failure screen shown');
    }
    if (state.frame && !state.hasLoad) {
      ready = true;
      break;
    }
    // Pokémon on a fresh zero-cache device downloads and extracts ROMs from Fridge for >20s;
    // once the iframe is framed, reporting >=6% real progress (past initial 4% creep), and error-free, pass.
    if (allowActiveProgress && state.frame && sawProgress && Date.now() - t0 >= 4000 && !summarizeErrors(tab.errors)) {
      ready = true;
      break;
    }
  }
  const ms = Date.now() - t0;
  if (!ready) {
    await tab.shot(shotsDir, `timeout-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
    throw new Error(`load timed out after ${ms}ms`);
  }
  await sleep(400);
  const errs = summarizeErrors(tab.errors);
  if (errs) {
    await tab.shot(shotsDir, `errors-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
    throw new Error(errs);
  }

  let holdExit = null;
  if (requireExit) {
    const box = await tab.js(`(() => {
      const el = document.querySelector('.kids-exit-btn');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {x: r.left + r.width / 2, y: r.top + r.height / 2};
    })()`);
    if (box) {
      await chrome.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1}, tab.sessionId);
      await sleep(1550);
      await chrome.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1}, tab.sessionId);
      holdExit = await tab.until(`Boolean(document.querySelector('.kids-launcher')) && !document.querySelector('.kids-stage')`, 'shelf after Hold-to-Exit', 4000).then(() => true).catch(() => false);
      if (!holdExit) {
        await tab.shot(shotsDir, `exit-fail-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
        throw new Error('Hold-to-Exit did not return to shelf');
      }
    }
  }
  return {ms, holdExit};
}

async function sample(slot, {shotsDir, onlyGame = null, configDir = CONFIG} = {}) {
  const checks = {
    connectivity: {status: 'failed'},
    guest_shelf: {status: 'not covered'},
    kids_shelf: {status: 'not covered'},
    kids_game: {status: 'not covered'},
    pokemon: {status: 'not covered'},
  };
  if (!(await checkOnline())) return checks;
  checks.connectivity = {status: 'ok'};

  // 1. Guest (signed-out) zero-cache check
  const guestChrome = await launchChrome();
  try {
    const t0 = Date.now();
    const tab = await openTab(guestChrome, {viewport: [1024, 768], mobile: false});
    await guestChrome.send('Page.navigate', {url: `${SITE}/arcade/kids`}, tab.sessionId);
    await tab.until(`Boolean(document.querySelector('.kids-launcher')) && Boolean(document.querySelector('.kids-notice'))`, 'guest shelf', 20_000);
    await sleep(400);
    const errs = summarizeErrors(tab.errors);
    if (errs) {
      await tab.shot(shotsDir, 'guest-errors');
      checks.guest_shelf = {status: 'failed', ms: Date.now() - t0, error: errs};
    } else {
      checks.guest_shelf = {status: 'ok', ms: Date.now() - t0};
    }
  } catch (err) {
    checks.guest_shelf = {status: 'failed', error: scrub(err.message).slice(0, 140)};
  } finally {
    await guestChrome.close();
  }

  // 2. Signed-in zero-cache shelf + rotating Kids game + Pokémon
  if (!existsSync(join(configDir, 'tester.key'))) return checks;
  const chrome = await launchChrome();
  try {
    const tShelf = Date.now();
    const tab = await openTab(chrome, {viewport: [390, 844], mobile: true});
    const signInUrl = getTesterSignInUrl('/arcade/kids');
    await chrome.send('Page.navigate', {url: signInUrl}, tab.sessionId);
    await tab.until(`location.pathname === '/arcade/kids' && document.querySelectorAll('.kids-launcher button[aria-label^="Play "]').length > 10`, 'signed-in Kids shelf', 25_000);
    await sleep(500);
    const health = await tab.js(`(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      brokenImages: [...document.images].filter(i => i.complete && i.naturalWidth === 0).length,
      games: [...new Set([...document.querySelectorAll('.kids-launcher button[aria-label^="Play "]')].map(b => b.getAttribute('aria-label').trim()))],
    }))()`);
    const shelfErrs = summarizeErrors(tab.errors);
    if (health.overflowX > 0 || health.brokenImages > 0 || shelfErrs) {
      await tab.shot(shotsDir, 'shelf-fail');
      checks.kids_shelf = {status: 'failed', ms: Date.now() - tShelf, error: shelfErrs || `overflowX=${health.overflowX} brokenImages=${health.brokenImages}`};
      return checks;
    }
    checks.kids_shelf = {status: 'ok', ms: Date.now() - tShelf, games: health.games.length};

    const kidsOnly = health.games.filter((label) => label !== 'Play Pokémon');
    const chosen = onlyGame || kidsOnly[slot % kidsOnly.length];
    try {
      const res = await launchAndVerifyGame(chrome, tab, chosen, {shotsDir, requireExit: true});
      checks.kids_game = {status: 'ok', game: chosen, ...res};
    } catch (err) {
      checks.kids_game = {status: 'failed', game: chosen, error: scrub(err.message).slice(0, 140)};
      // Reload clean shelf before testing Pokémon
      await chrome.send('Page.navigate', {url: `${SITE}/arcade/kids`}, tab.sessionId);
      await tab.until(`document.querySelectorAll('.kids-launcher button[aria-label^="Play "]').length > 10`, 'shelf reload', 15_000).catch(() => {});
    }

    const hasPokemon = await tab.js(`Boolean([...document.querySelectorAll('.kids-launcher button[aria-label^="Play "]')].find(b => b.getAttribute('aria-label')?.trim() === 'Play Pokémon'))`);
    if (hasPokemon) {
      try {
        const res = await launchAndVerifyGame(chrome, tab, 'Play Pokémon', {shotsDir, allowActiveProgress: true, requireExit: false});
        checks.pokemon = {status: 'ok', game: 'Play Pokémon', ms: res.ms};
      } catch (err) {
        checks.pokemon = {status: 'failed', game: 'Play Pokémon', error: scrub(err.message).slice(0, 140)};
      }
    }
  } catch (err) {
    if (checks.kids_shelf.status === 'not covered') {
      checks.kids_shelf = {status: 'failed', error: scrub(err.message).slice(0, 140)};
    }
  } finally {
    await chrome.close();
  }

  if (Object.values(checks).some((c) => c.status === 'failed') && !(await checkOnline())) {
    checks.connectivity = {status: 'failed'};
  }
  return checks;
}

async function main() {
  const {values: flags} = parseArgs({
    options: {
      'dry-run': {type: 'boolean', default: false},
      json: {type: 'boolean', default: false},
      'print-launchd': {type: 'boolean', default: false},
      game: {type: 'string'},
      shots: {type: 'string'},
    },
  });
  if (flags['print-launchd']) {
    process.stdout.write(printLaunchd());
    return;
  }
  const killTimer = setTimeout(() => {
    process.stdout.write(JSON.stringify({status: 'unknown', error: 'run timed out'}) + '\n');
    process.exit(1);
  }, RUN_TIMEOUT_MS);
  killTimer.unref();

  const now = Math.floor(Date.now() / 1000);
  const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
  const slot = Math.floor(now / INTERVAL);
  const shotsDir = flags.shots || DEFAULT_SHOTS;
  const checks = await sample(slot, {shotsDir, onlyGame: flags.game || null});
  const [status, message] = decide(state, checks, now);
  const result = {status, checks, dry_run: flags['dry-run'], message};

  if (!flags['dry-run']) {
    if (message) {
      try {
        await notify(message);
        const active = new Set(state.active || []);
        state.active = status === 'failed' ? [...new Set([...active, ...(state.pending || [])])].sort() : [];
        state.sent = now;
        result.notification = 'sent';
      } catch {
        result.notification = 'failed';
      }
    }
    await mkdir(dirname(STATE), {recursive: true, mode: 0o700});
    const tmp = `${STATE}.tmp`;
    await writeFile(tmp, JSON.stringify(state), {mode: 0o600});
    await rename(tmp, STATE);
  }

  process.stdout.write(JSON.stringify(result, null, flags.json ? undefined : 2) + '\n');
  process.exitCode = (result.status !== 'ok' || result.notification === 'failed') ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) {
  main().catch((err) => {
    process.stdout.write(JSON.stringify({status: 'unknown', error: scrub(err.message)}) + '\n');
    process.exit(1);
  });
}
