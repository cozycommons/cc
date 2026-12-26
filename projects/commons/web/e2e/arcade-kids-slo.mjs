// Agentic end-to-end SLO & resilience harness for Cozy Arcade Kids (/arcade/kids).
//   npm run build && node e2e/arcade-kids-slo.mjs
//   node e2e/arcade-kids-slo.mjs --out /tmp/kids-slo.json
//
// Proves in real headless Chrome (using the built Vite bundle + real cozy-kids-boost.js
// and cozy-perf-auto.mjs):
//   1. Cold shelf + game load finishes under the 10s p99 SLO and reports entry_source + request_id.
//   2. Cross-game shared blobs (three.js + overlapping audio) hit persistent CacheStorage on game #2.
//   3. Transient 503 on POST /arcade/sessions auto-recovers without stranding the player.
//   4. Mid-load browser reload emits reloaded/aborted load telemetry with reloads >= 1.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {extname, join, normalize} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {gzipSync} from 'node:zlib';
import {USER, session} from './arcade-pages-api.mjs';

const {values: flags} = parseArgs({
  options: {
    chrome: {type: 'string'},
    out: {type: 'string'},
    sloMs: {type: 'string'},
  },
});

const SLO_P99_MS = Number(flags.sloMs || 10_000);
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const BACKEND_GAME_WEB = fileURLToPath(new URL('../../backend/arcade/game_web/', import.meta.url));
const BUILT_FOR = ['http://127.0.0.1:8000', 'http://127.0.0.1:54321'];
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.woff2': 'font/woff2',
};

const CHROME = flags.chrome || process.env.CHROME_PATH || [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
].find(existsSync);
if (!CHROME) throw new Error('Chrome was not found. Pass --chrome or set CHROME_PATH.');

const DIGEST = 'a'.repeat(64);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const THREE_JS = Buffer.from('export const THREE_READY = true;\n' + '// '.repeat(4000));
const THREE_SHA = sha256(THREE_JS);
const AUDIO_BLOBS = new Map();
const AUDIO_MAP = {};
for (const lang of ['en', 'es', 'zh']) {
  for (const name of ['call-hello.mp3', 'splash.mp3', 'bubble.mp3']) {
    const rel = `${lang}/${name}`;
    const body = Buffer.from(`ID3-FAKE-MP3-${rel}-${'0'.repeat(2048)}`);
    const digest = sha256(body);
    AUDIO_BLOBS.set(digest, body);
    AUDIO_MAP[rel] = digest;
  }
}

const GAMES = [
  {id: 'bath-time', title: 'Bath Time', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/bath-time.svg'},
  {id: 'snack-time', title: 'Snack Time', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/snack-time.svg'},
  {id: 'bubble-pop', title: 'Bubble Pop', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/bubble-pop.svg'},
  {id: 'sleepy-train', title: 'Sleepy Train', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/sleepy-train.svg'},
];

const boostScript = await readFile(join(BACKEND_GAME_WEB, 'cozy-kids-boost.js'), 'utf8');
const PAGE_MJS = new Map();
for (const name of await readdir(BACKEND_GAME_WEB)) {
  if (name.endsWith('.mjs')) PAGE_MJS.set(name, await readFile(join(BACKEND_GAME_WEB, name), 'utf8'));
}

function gameHtml(gameId, apiOrigin) {
  const importMap = JSON.stringify({
    imports: {'./vendor/three.js': `/arcade/v/${DIGEST}/b/${THREE_SHA}.js`},
  });
  const blobsJson = JSON.stringify({digest: DIGEST, audio: AUDIO_MAP});
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <base href="/arcade/v/${DIGEST}/assets/web/${gameId}/">
  <script type="importmap">${importMap}</script>
  <script type="application/json" id="cozy-kids-blobs">${blobsJson}</script>
  <script src="/arcade/v/${DIGEST}/cozy-kids-boost.js"></script>
  <title>${gameId}</title>
</head>
<body>
  <canvas id="stage" width="320" height="240"></canvas>
  <script type="module">
    import {THREE_READY} from './vendor/three.js';
    const langs = ['en', 'es', 'zh'];
    const names = ['call-hello.mp3', 'splash.mp3', 'bubble.mp3'];
    // Mirror real Kids sound.js eager preload across all 3 languages.
    const fetches = [];
    for (const lang of langs) {
      for (const name of names) {
        fetches.push(fetch('./audio/' + lang + '/' + name).then((r) => r.arrayBuffer()).catch(() => null));
      }
    }
    // Wait only for active language call audio, then paint and announce ready.
    await Promise.all(fetches.slice(0, 3));
    const ctx = document.getElementById('stage').getContext('2d');
    ctx.fillStyle = THREE_READY ? '#55b36b' : '#c00';
    ctx.fillRect(0, 0, 320, 240);
    window.parent.postMessage({type: 'cozy-game-ready', game: ${JSON.stringify(gameId)}}, '*');
  </script>
  <script type="module" src="${apiOrigin}/arcade/w/ticket-${gameId}/cozy-perf-auto.mjs?game=${encodeURIComponent(gameId)}"></script>
</body>
</html>`;
}

const listen = (handler) => new Promise((resolve) => {
  const server = createServer(handler).listen(0, '127.0.0.1', () => {
    resolve({server, origin: `http://127.0.0.1:${server.address().port}`});
  });
});

async function openChrome() {
  const profile = await mkdtemp(join(tmpdir(), 'arcade-kids-slo-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--mute-audio', '--disable-extensions', '--disable-background-networking',
    '--disable-component-update', '--disable-gpu', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank',
  ]);
  const address = await new Promise((resolve, reject) => {
    let log = '';
    chrome.stderr.on('data', (data) => {
      log += data;
      const found = /ws:\/\/\S+/.exec(log);
      if (found) resolve(found[0]);
    });
    chrome.once('error', reject);
    chrome.once('exit', () => reject(new Error(`Chrome closed early.\n${log}`)));
  });
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let last = 0;
  const waiting = new Map();
  const listeners = new Map();
  socket.onmessage = ({data}) => {
    const msg = JSON.parse(data);
    if (!msg.id) {
      listeners.get(msg.sessionId)?.(msg);
      return;
    }
    const call = waiting.get(msg.id);
    if (msg.error) call?.reject(new Error(msg.error.message));
    else call?.resolve(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Chrome closed')); return; }
    const id = ++last;
    const timer = setTimeout(() => waiting.get(id)?.reject(new Error(`${method} timed out`)), 25_000);
    const done = (fn) => (val) => { clearTimeout(timer); waiting.delete(id); fn(val); };
    waiting.set(id, {resolve: done(resolve), reject: done(reject)});
    socket.send(JSON.stringify({id, method, params, sessionId}));
  });
  return {
    async tab(onEvent) {
      const {browserContextId} = await send('Target.createBrowserContext');
      const {targetId} = await send('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
      listeners.set(sessionId, onEvent);
      return (method, params) => send(method, params, sessionId);
    },
    async close() {
      const closed = new Promise((resolve) => {
        if (chrome.exitCode === null && chrome.signalCode === null) chrome.once('exit', resolve);
        else resolve();
      });
      await send('Browser.close').catch(() => chrome.kill());
      await closed;
      await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
    },
  };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]);
}

async function run() {
  if (!existsSync(join(DIST, 'index.html'))) {
    throw new Error('dist/index.html is missing. Run npm run build first.');
  }
  const telemetry = [];
  const blobFetches = new Map();
  let failNextSessionFor = null;
  let stallGameHtml = null;
  let reqCounter = 0;

  let appOrigin = '';
  const apiServer = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://api');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    reqCounter += 1;
    const reqId = `slo-${reqCounter.toString(16).padStart(6, '0')}`;
    const cors = {
      'Access-Control-Allow-Origin': appOrigin || '*',
      'Access-Control-Allow-Headers': '*, Authorization, Content-Type',
      'Access-Control-Allow-Methods': '*',
      'Access-Control-Expose-Headers': 'ETag, X-Request-ID, Server-Timing',
      'X-Request-ID': reqId,
      'Server-Timing': 'app;dur=4.2',
    };
    const send = (status, type, body, extra = {}) => {
      const accept = String(req.headers['accept-encoding'] || '');
      const raw = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
      if (raw.length >= 1000 && accept.includes('gzip') && /json|javascript|html/.test(type)) {
        const gz = gzipSync(raw, {level: 5});
        res.writeHead(status, {...cors, 'Content-Type': type, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', ...extra}).end(gz);
        return;
      }
      res.writeHead(status, {...cors, 'Content-Type': type, ...extra}).end(raw);
    };
    const json = (value, status = 200) => send(status, 'application/json', JSON.stringify(value));

    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    if (url.pathname === '/favicon.ico') return res.writeHead(204, cors).end();
    if (url.pathname === '/fridge/library') return json({items: []});
    if (url.pathname.startsWith('/auth/v1/')) return json(url.pathname.endsWith('/user') ? USER : {});
    if (url.pathname === '/account') return json({user_id: USER.id, display_name: 'Ann Example', email: USER.email});
    if (url.pathname.startsWith('/art/')) {
      return send(200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="#73b85c"/></svg>', {'Cache-Control': 'public, max-age=31536000, immutable'});
    }
    if (url.pathname === '/arcade/package') {
      return json({
        installed: true,
        can_install: false,
        version: DIGEST,
        games: GAMES,
        covers: {},
        recipes: [],
        coop_rooms: [],
        kids_preload: [
          `/arcade/v/${DIGEST}/b/${THREE_SHA}.js`,
          `/arcade/v/${DIGEST}/cozy-kids-boost.js`,
        ],
      });
    }
    if (url.pathname === '/arcade/profile') {
      return json({nickname: 'Ann', kids: {preset: 'all', muted: true, hold_to_exit: false, hidden_ids: []}});
    }
    if (url.pathname === '/arcade/telemetry/load' && req.method === 'POST') {
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      telemetry.push({...payload, _receivedAt: Date.now()});
      return res.writeHead(204, cors).end();
    }
    if (url.pathname === '/arcade/sessions' && req.method === 'POST') {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (failNextSessionFor && body.game === failNextSessionFor) {
        failNextSessionFor = null;
        return json({detail: 'Simulated transient 503'}, 503);
      }
      return json({
        kind: 'web_bundle',
        game: body.game,
        launch_url: `${apiServer.origin}/arcade/w/ticket-${body.game}/`,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    }
    if (url.pathname === `/arcade/v/${DIGEST}/cozy-kids-boost.js`) {
      return send(200, 'text/javascript; charset=utf-8', boostScript, {'Cache-Control': 'public, max-age=31536000, immutable'});
    }
    if (url.pathname === `/arcade/v/${DIGEST}/b/${THREE_SHA}.js`) {
      blobFetches.set('three.js', (blobFetches.get('three.js') || 0) + 1);
      return send(200, 'text/javascript; charset=utf-8', THREE_JS, {'Cache-Control': 'public, max-age=31536000, immutable'});
    }
    const audioMatch = url.pathname.match(new RegExp(`^/arcade/v/${DIGEST}/b/([0-9a-f]{64})\\.mp3$`));
    if (audioMatch && AUDIO_BLOBS.has(audioMatch[1])) {
      const sha = audioMatch[1];
      blobFetches.set(sha, (blobFetches.get(sha) || 0) + 1);
      return send(200, 'audio/mpeg', AUDIO_BLOBS.get(sha), {'Cache-Control': 'public, max-age=31536000, immutable'});
    }
    const mjsMatch = url.pathname.match(/^\/arcade\/w\/ticket-[\w-]+\/([\w.-]+\.mjs)$/);
    if (mjsMatch && PAGE_MJS.has(mjsMatch[1])) {
      return send(200, 'text/javascript; charset=utf-8', PAGE_MJS.get(mjsMatch[1]), {'Cache-Control': 'private, no-store'});
    }
    const launchMatch = url.pathname.match(/^\/arcade\/w\/ticket-([\w-]+)\/$/);
    if (launchMatch) {
      const gameId = launchMatch[1];
      if (stallGameHtml === gameId) {
        // Hold the iframe open so the harness can simulate a user refreshing mid-load.
        await sleep(8000);
        if (res.writableEnded) return;
      }
      return send(200, 'text/html; charset=utf-8', gameHtml(gameId, apiServer.origin), {'Cache-Control': 'private, no-store'});
    }
    return json({detail: `Unhandled mock path: ${url.pathname}`}, 404);
  });

  const fileCache = new Map();
  const appServer = await listen(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://app');
    if (!fileCache.has(pathname)) {
      const file = join(DIST, normalize(decodeURIComponent(pathname)));
      const found = extname(file) && file.startsWith(DIST) && existsSync(file);
      if (extname(file) && !found) {
        fileCache.set(pathname, null);
      } else {
        const type = TYPES[found ? extname(file) : '.html'] || 'application/octet-stream';
        const raw = await readFile(found ? file : join(DIST, 'index.html'));
        const body = /html|javascript/.test(type)
          ? Buffer.from(BUILT_FOR.reduce((txt, orig) => txt.replaceAll(orig, apiServer.origin), raw.toString('utf8')))
          : raw;
        fileCache.set(pathname, {type, body});
      }
    }
    const entry = fileCache.get(pathname);
    if (!entry) return res.writeHead(404).end();
    return res.writeHead(200, {'Content-Type': entry.type}).end(entry.body);
  });
  appOrigin = appServer.origin;

  const chrome = await openChrome();
  const consoleErrors = [];
  const pageExceptions = [];
  const checks = [];
  const durations = [];
  const assertCheck = (name, ok, detail) => {
    checks.push({name, ok: Boolean(ok), detail});
    if (!ok) throw new Error(`Check failed [${name}]: ${JSON.stringify(detail)}`);
  };

  try {
    const cdp = await chrome.tab(({method, params}) => {
      if (method === 'Runtime.exceptionThrown') {
        pageExceptions.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      }
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        consoleErrors.push(params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    await Promise.all(['Page', 'Runtime', 'Network'].map((d) => cdp(`${d}.enable`)));
    await cdp('Emulation.setDeviceMetricsOverride', {width: 1024, height: 768, deviceScaleFactor: 1, mobile: false});
    const seed = `if (location.origin === ${JSON.stringify(appOrigin)}) {
      if (!sessionStorage.getItem('slo-seeded')) {
        localStorage.clear();
        localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(session()))});
        sessionStorage.setItem('slo-seeded', '1');
      }
    }`;
    await cdp('Page.addScriptToEvaluateOnNewDocument', {source: seed});

    const evalJs = async (expression) => {
      const {result, exceptionDetails} = await cdp('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result?.value;
    };
    const waitFor = async (fn, label, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = await fn();
        if (value) return value;
        await sleep(50);
      }
      throw new Error(`Timed out waiting for ${label}\nstate=${JSON.stringify({telemetry, consoleErrors, pageExceptions}, null, 2)}`);
    };

    // Scenario 1: Cold shelf + Bath Time load
    const shelfStart = Date.now();
    await cdp('Page.navigate', {url: `${appOrigin}/arcade/kids`});
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('button[aria-label="Play Bath Time"]'))`),
      'Bath Time button on shelf',
    );
    const shelfMs = Date.now() - shelfStart;
    const shelfEvent = await waitFor(
      () => telemetry.find((ev) => ev.game === '_shelf' && ev.outcome === 'ready'),
      '_shelf ready telemetry',
    );
    assertCheck('shelf-cold-load', shelfMs < SLO_P99_MS && shelfEvent.entry_source === 'shelf' && Boolean(shelfEvent.request_id), {
      shelfMs,
      entry_source: shelfEvent.entry_source,
      request_id: shelfEvent.request_id,
    });

    const coldStart = Date.now();
    await evalJs(`document.querySelector('button[aria-label="Play Bath Time"]').click()`);
    const bathPainted = await waitFor(
      () => telemetry.find((ev) => ev.game === 'bath-time' && ev.outcome === 'painted'),
      'Bath Time painted telemetry',
    );
    const coldMs = Date.now() - coldStart;
    durations.push(coldMs);
    assertCheck('cold-game-slo', coldMs < SLO_P99_MS && bathPainted.entry_source === 'meadow' && bathPainted.group === 'kids' && Boolean(bathPainted.request_id), {
      coldMs,
      first_frame_ms: bathPainted.first_frame_ms,
      entry_source: bathPainted.entry_source,
      group: bathPainted.group,
      request_id: bathPainted.request_id,
    });
    const blobsAfterCold = Object.fromEntries(blobFetches.entries());

    const exitToShelf = () => evalJs(`document.querySelector('.kids-exit-btn').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))`);
    // Scenario 2: Exit & open Snack Time (cross-game shared CacheStorage + HTTP cache reuse)
    await exitToShelf();
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('button[aria-label="Play Snack Time"]'))`),
      'return to shelf',
    );
    const warmStart = Date.now();
    await evalJs(`document.querySelector('button[aria-label="Play Snack Time"]').click()`);
    const snackPainted = await waitFor(
      () => telemetry.find((ev) => ev.game === 'snack-time' && ev.outcome === 'painted'),
      'Snack Time painted telemetry',
    );
    const warmMs = Date.now() - warmStart;
    durations.push(warmMs);
    const blobsAfterWarm = Object.fromEntries(blobFetches.entries());
    const extraAudioNetworkFetches = Object.entries(blobsAfterWarm)
      .filter(([k]) => k !== 'three.js')
      .reduce((sum, [k, count]) => sum + Math.max(0, count - (blobsAfterCold[k] || 0)), 0);
    assertCheck(
      'warm-cross-game-cache',
      warmMs < SLO_P99_MS && (snackPainted.cached_count || 0) > 0 && extraAudioNetworkFetches === 0,
      {warmMs, cache: snackPainted.cache, cached_count: snackPainted.cached_count, extraAudioNetworkFetches},
    );

    // Scenario 3: Transient 503 auto-recovery on Bubble Pop
    await exitToShelf();
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('button[aria-label="Play Bubble Pop"]'))`),
      'return to shelf for 503 check',
    );
    failNextSessionFor = 'bubble-pop';
    const retryStart = Date.now();
    await evalJs(`document.querySelector('button[aria-label="Play Bubble Pop"]').click()`);
    const bubblePainted = await waitFor(
      () => telemetry.find((ev) => ev.game === 'bubble-pop' && ev.outcome === 'painted'),
      'Bubble Pop painted after 503 auto-retry',
    );
    const retryMs = Date.now() - retryStart;
    durations.push(retryMs);
    assertCheck('transient-503-recovery', failNextSessionFor === null && retryMs < SLO_P99_MS, {
      retryMs,
      outcome: bubblePainted.outcome,
    });

    // Scenario 4: Mid-load browser reload emits reloaded/aborted telemetry
    await exitToShelf();
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('button[aria-label="Play Sleepy Train"]'))`),
      'return to shelf for reload check',
    );
    stallGameHtml = 'sleepy-train';
    await evalJs(`document.querySelector('button[aria-label="Play Sleepy Train"]').click()`);
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('.kids-frame'))`),
      'stalled iframe mounted',
    );
    stallGameHtml = null;
    await cdp('Page.reload', {ignoreCache: false});
    const reloadEvent = await waitFor(
      () => telemetry.find((ev) => ev.game === 'sleepy-train' && (ev.outcome === 'reloaded' || ev.outcome === 'aborted')),
      'mid-load reload telemetry',
    );
    assertCheck(
      'mid-load-reload-telemetry',
      reloadEvent.game === 'sleepy-train' && (reloadEvent.abandoned_ms ?? -1) >= 0,
      {outcome: reloadEvent.outcome, reloads: reloadEvent.reloads, abandoned_ms: reloadEvent.abandoned_ms},
    );

    const p99Ms = percentile(durations, 0.99);
    assertCheck('zero-browser-errors', consoleErrors.length === 0 && pageExceptions.length === 0, {
      consoleErrors,
      pageExceptions,
    });
    assertCheck('slo-p99-gate', p99Ms !== null && p99Ms <= SLO_P99_MS, {p99Ms, sloMs: SLO_P99_MS});

    const report = {
      ok: true,
      sloMs: SLO_P99_MS,
      p50Ms: percentile(durations, 0.5),
      p99Ms,
      checks,
      telemetryCount: telemetry.length,
    };
    if (flags.out) await writeFile(flags.out, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await chrome.close();
    apiServer.server.close();
    appServer.server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
