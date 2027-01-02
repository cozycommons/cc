// Agentic end-to-end SLO & resilience harness for Cozy Arcade Kids (/arcade/kids).
//   npm run build && node e2e/arcade-kids-slo.mjs
//   node e2e/arcade-kids-slo.mjs --out /tmp/kids-slo.json
//   node e2e/arcade-kids-slo.mjs --dist /tmp/another-build
//
// Proves in real headless Chrome (using the built Vite bundle + real cozy-kids-boost.js
// and cozy-perf-auto.mjs):
//   1. Cold shelf + game load finishes under the 10s p99 SLO and reports entry_source + request_id.
//   2. The cold game downloads its call and active-language clips, and holds every other language back until
//      after its first paint.
//   3. Game #2 plays the same clips from CacheStorage, with no audio request reaching the server.
//   4. Transient 503 on POST /arcade/sessions auto-recovers without stranding the player.
//   5. Mid-load browser reload emits reloaded/aborted load telemetry.
//   6. The id a report names is one the server saw on that launch, on the report's own trace.
//   7. A launch that keeps failing shows a photo code that decodes to the trace it reported, and Try again works.
//   8. The shelf warms the shared scripts through the hidden frame, and an arcade release then downloads only the
//      files it changed.
//   9. Back leaves a game for the shelf.
//  10. No request got a 404, so a mock that has drifted from the real page fails the run.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {extname, join, normalize, resolve, sep} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {gzipSync} from 'node:zlib';
import {decodePhotoCode} from '../../../../packages/cozy-perf/src/photoCode.mjs';
import {parseTraceFromRequestId} from '../../../../packages/cozy-perf/src/trace.mjs';
import {USER, session} from './arcade-pages-api.mjs';

const {values: flags} = parseArgs({
  options: {
    chrome: {type: 'string'},
    dist: {type: 'string'},
    out: {type: 'string'},
    sloMs: {type: 'string'},
  },
});

const SLO_P99_MS = Number(flags.sloMs || 10_000);
const DIST = join(resolve(flags.dist || fileURLToPath(new URL('../dist/', import.meta.url))), sep);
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
const NEXT_DIGEST = 'b'.repeat(64);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const THREE_JS = Buffer.from('export const THREE_READY = true;\n' + '// '.repeat(4000));
const THREE_SHA = sha256(THREE_JS);
// The flat names real Kids games use: `call-` clips play in every language, the rest are `<language>-<word>`.
const CALL_CLIPS = ['call-cow.mp3', 'call-duck.mp3'];
const WORD_CLIPS = ['bear', 'hello', 'splash'];
const clipsFor = (prefix) => WORD_CLIPS.map((word) => `${prefix}-${word}.mp3`);
// A first-time player has no saved language, and cozy-kids-boost.js then plays Mandarin.
const ACTIVE_CLIPS = [...CALL_CLIPS, ...clipsFor('zh')];
const HELD_BACK_CLIPS = [...clipsFor('say'), ...clipsFor('yue')];
const ALL_CLIPS = [...HELD_BACK_CLIPS, ...ACTIVE_CLIPS];
const AUDIO_BLOBS = new Map();
const AUDIO_MAP = {};
for (const file of ALL_CLIPS) {
  const body = Buffer.from(`ID3-FAKE-MP3-${file}-${'0'.repeat(2048)}`);
  const digest = sha256(body);
  AUDIO_BLOBS.set(digest, {file, body});
  AUDIO_MAP[file] = digest;
}

const GAMES = [
  {id: 'dino-eggs', title: 'Dino Eggs', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/dino-eggs.svg'},
  {id: 'pizza-oven', title: 'Pizza Oven', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/pizza-oven.svg'},
  {id: 'bubble-pop', title: 'Bubble Pop', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/bubble-pop.svg'},
  {id: 'sleepy-train', title: 'Sleepy Train', kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0], thumb_url: '/art/sleepy-train.svg'},
];

const boostScript = await readFile(join(BACKEND_GAME_WEB, 'cozy-kids-boost.js'), 'utf8');
const BOOST_SHA = sha256(boostScript);
// The next release says one word differently and leaves every other file alone.
const NEW_CLIP = {file: 'zh-hello.mp3', body: Buffer.from(`ID3-FAKE-MP3-new-hello-${'0'.repeat(2048)}`)};
const NEW_CLIP_SHA = sha256(NEW_CLIP.body);
AUDIO_BLOBS.set(NEW_CLIP_SHA, NEW_CLIP);
const voicesOf = (digest) => (digest === NEXT_DIGEST ? {...AUDIO_MAP, [NEW_CLIP.file]: NEW_CLIP_SHA} : AUDIO_MAP);
// The real page, straight from the route that serves it.
const WARM_SCRIPT = [...(await readFile(join(BACKEND_GAME_WEB, '../routes.py'), 'utf8'))
  .match(/_KIDS_WARM_SCRIPT = \(([\s\S]*?)\r?\n\)/)[1].matchAll(/"(.*)"/g)].map(([, line]) => line.replaceAll('\\\\', '\\')).join('');
const PAGE_MJS = new Map();
for (const name of await readdir(BACKEND_GAME_WEB)) {
  if (name.endsWith('.mjs')) PAGE_MJS.set(name, await readFile(join(BACKEND_GAME_WEB, name), 'utf8'));
}

function gameHtml(gameId, apiOrigin, digest) {
  const importMap = JSON.stringify({
    imports: {'./vendor/three.js': `/arcade/b/${THREE_SHA}.js`},
  });
  const blobsJson = JSON.stringify({digest, active: true, audio: voicesOf(digest)});
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <base href="/arcade/v/${digest}/assets/web/${gameId}/">
  <script type="importmap">${importMap}</script>
  <script type="application/json" id="cozy-kids-blobs">${blobsJson}</script>
  <script src="/arcade/b/${BOOST_SHA}.js"></script>
  <title>${gameId}</title>
</head>
<body>
  <canvas id="stage" width="320" height="240"></canvas>
  <script type="module">
    import {THREE_READY} from './vendor/three.js';
    // Like a real game's sound.js: ask for every clip at once. The held-back ones come first, so only the
    // boost script can put the active language ahead of them.
    const active = new Set(${JSON.stringify(ACTIVE_CLIPS)});
    const clips = ${JSON.stringify(ALL_CLIPS)}.map((file) => ({
      file,
      played: fetch('./audio/' + file).then((r) => {
        if (!r.ok) throw new Error(file + ': ' + r.status);
        return r.arrayBuffer();
      }),
    }));
    window.__sloClips = Promise.all(clips.map((clip) => clip.played)).then((all) => all.length);
    window.__sloClips.catch(() => {});
    await Promise.all(clips.filter((clip) => active.has(clip.file)).map((clip) => clip.played));
    const ctx = document.getElementById('stage').getContext('2d');
    ctx.fillStyle = THREE_READY ? '#55b36b' : '#c00';
    ctx.fillRect(0, 0, 320, 240);
    window.__sloPaintedAt = Date.now();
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
    // Arcade reports nothing from a browser that says it is automated, and this run checks those reports.
    '--disable-blink-features=AutomationControlled',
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
      const onEvent = typeof msg.sessionId === 'string' ? listeners.get(msg.sessionId) : null;
      if (typeof onEvent === 'function') onEvent(msg);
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
    throw new Error(`${join(DIST, 'index.html')} is missing. Run npm run build first.`);
  }
  const telemetry = [];
  const audioFetches = [];
  const scriptFetches = [];
  let release = DIGEST;
  const notFound = [];
  const seenIds = new Map();
  let failSessions = 0;
  let failNextSessionFor = null;
  let stallGameHtml = null;
  let reqCounter = 0;

  let appOrigin = '';
  const apiServer = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://api');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    reqCounter += 1;
    // Like the real API: keep a well-formed id from the page, make one otherwise.
    const sent = String(req.headers['x-request-id'] || '');
    const reqId = /^[A-Za-z0-9._-]{4,64}$/.test(sent) ? sent : `slo-${reqCounter.toString(16).padStart(6, '0')}`;
    if (sent) seenIds.set(sent, `${req.method} ${url.pathname}`);
    const cors = {
      'Access-Control-Allow-Origin': appOrigin || '*',
      'Access-Control-Allow-Headers': '*, Authorization, Content-Type',
      'Access-Control-Allow-Methods': '*',
      'Access-Control-Expose-Headers': 'ETag, X-Request-ID, Server-Timing',
      'X-Request-ID': reqId,
      'Server-Timing': 'app;dur=4.2',
    };
    const send = (status, type, body, extra = {}) => {
      if (status === 404) notFound.push(`${req.method} api ${url.pathname}`);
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
        version: release,
        games: GAMES,
        covers: {},
        recipes: [],
        coop_rooms: [],
        kids_preload: [
          `/arcade/b/${THREE_SHA}.js`,
          `/arcade/b/${BOOST_SHA}.js`,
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
      if (failSessions > 0) {
        failSessions -= 1;
        return json({detail: 'Simulated outage'}, 503);
      }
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
    const script = {[`/arcade/b/${BOOST_SHA}.js`]: boostScript, [`/arcade/b/${THREE_SHA}.js`]: THREE_JS}[url.pathname];
    if (script) {
      scriptFetches.push(url.pathname);
      return send(200, 'text/javascript; charset=utf-8', script, {'Cache-Control': 'private, max-age=31536000, immutable'});
    }
    if (url.pathname === '/arcade/w/kids-warm') {
      return send(200, 'text/html; charset=utf-8', `<!doctype html><head><script>${WARM_SCRIPT}</script>`, {'Cache-Control': 'private, no-store'});
    }
    const asking = url.pathname.match(/^\/arcade\/v\/([0-9a-f]{64})\/cozy-kids-active$/);
    if (asking) return json({active: asking[1] === release});
    const voices = url.pathname.match(/^\/arcade\/v\/([0-9a-f]{64})\/cozy-kids-voices\.json$/);
    if (voices) return json(Object.values(voicesOf(voices[1])).map((digest) => digest.slice(0, 16)));
    const audioMatch = url.pathname.match(/^\/arcade\/b\/([0-9a-f]{64})\.mp3$/);
    if (audioMatch && AUDIO_BLOBS.has(audioMatch[1])) {
      const {file, body} = AUDIO_BLOBS.get(audioMatch[1]);
      audioFetches.push({file, at: Date.now()});
      return send(200, 'audio/mpeg', body, {'Cache-Control': 'public, max-age=31536000, immutable'});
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
      return send(200, 'text/html; charset=utf-8', gameHtml(gameId, apiServer.origin, release), {'Cache-Control': 'private, no-store'});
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
    if (!entry) {
      notFound.push(`${req.method} app ${pathname}`);
      return res.writeHead(404).end();
    }
    return res.writeHead(200, {'Content-Type': entry.type}).end(entry.body);
  });
  appOrigin = appServer.origin;

  const chrome = await openChrome();
  const consoleErrors = [];
  const pageExceptions = [];
  const contexts = new Map();
  const checks = [];
  const durations = [];
  const assertCheck = (name, ok, detail) => {
    checks.push({name, ok: Boolean(ok), detail});
    if (!ok) throw new Error(`Check failed [${name}]: ${JSON.stringify(detail)}`);
  };

  try {
    const cdp = await chrome.tab(({method, params}) => {
      if (method === 'Runtime.executionContextCreated') contexts.set(params.context.id, params.context);
      if (method === 'Runtime.executionContextDestroyed') contexts.delete(params.executionContextId);
      if (method === 'Runtime.executionContextsCleared') contexts.clear();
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

    const evalJs = async (expression, contextId) => {
      const {result, exceptionDetails} = await cdp('Runtime.evaluate', {expression, contextId, awaitPromise: true, returnByValue: true});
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
      throw new Error(`Timed out waiting for ${label}\nstate=${JSON.stringify({telemetry, consoleErrors, pageExceptions, notFound}, null, 2)}`);
    };
    // Reads the boost script's own counters inside the game's frame, once every clip the game asked for has arrived.
    const gameSound = (gameId) => waitFor(async () => {
      for (const {id, origin} of [...contexts.values()].reverse()) {
        if (origin !== apiServer.origin) continue;
        const found = await evalJs(`document.title === ${JSON.stringify(gameId)} && window.__sloPaintedAt
          ? window.__sloClips.then((clips) => ({clips, paintedAt: window.__sloPaintedAt, ...window.__cozyBoostStats}))
          : null`, id).catch(() => null);
        if (found) return found;
      }
      return null;
    }, `${gameId} clips`);

    // Scenario 1: Cold shelf + Dino Eggs load
    const shelfStart = Date.now();
    await cdp('Page.navigate', {url: `${appOrigin}/arcade/kids`});
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('button[aria-label="Play Dino Eggs"]'))`),
      'Dino Eggs button on shelf',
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

    const traced = (event, route) => parseTraceFromRequestId(event.request_id)?.trace === event.trace
      && seenIds.get(event.request_id) === route;
    assertCheck('shelf-request-trace', traced(shelfEvent, 'GET /arcade/package'), {
      request_id: shelfEvent.request_id, trace: shelfEvent.trace, seen: seenIds.get(shelfEvent.request_id),
    });

    const coldStart = Date.now();
    await evalJs(`document.querySelector('button[aria-label="Play Dino Eggs"]').click()`);
    const dinoPainted = await waitFor(
      () => telemetry.find((ev) => ev.game === 'dino-eggs' && ev.outcome === 'painted'),
      'Dino Eggs painted telemetry',
    );
    const coldMs = Date.now() - coldStart;
    durations.push(coldMs);
    assertCheck('cold-game-slo', coldMs < SLO_P99_MS && dinoPainted.entry_source === 'meadow' && dinoPainted.group === 'kids' && Boolean(dinoPainted.request_id), {
      coldMs,
      first_frame_ms: dinoPainted.first_frame_ms,
      entry_source: dinoPainted.entry_source,
      group: dinoPainted.group,
      request_id: dinoPainted.request_id,
    });
    assertCheck('game-request-trace', traced(dinoPainted, 'POST /arcade/sessions') && dinoPainted.trace !== shelfEvent.trace && !dinoPainted.photo_code, {
      request_id: dinoPainted.request_id, trace: dinoPainted.trace, seen: seenIds.get(dinoPainted.request_id),
    });
    const coldSound = await gameSound('dino-eggs');
    const coldAudioFetches = audioFetches.length;
    const beforePaint = audioFetches.filter(({at}) => at <= coldSound.paintedAt).map(({file}) => file).sort();
    const afterPaint = audioFetches.filter(({at}) => at > coldSound.paintedAt).map(({file}) => file).sort();
    assertCheck(
      'cold-active-language-first',
      JSON.stringify(beforePaint) === JSON.stringify([...ACTIVE_CLIPS].sort())
        && JSON.stringify(afterPaint) === JSON.stringify([...HELD_BACK_CLIPS].sort())
        && coldSound.clips === ALL_CLIPS.length && coldSound.networkFetches === coldAudioFetches
        && coldSound.deferred === HELD_BACK_CLIPS.length && coldSound.cacheHits === 0,
      {coldAudioFetches, beforePaint, afterPaint, coldSound},
    );

    const exitToShelf = () => evalJs(`document.querySelector('.kids-exit-btn').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))`);
    // Scenario 2: Exit & open Pizza Oven, which shares every clip with Dino Eggs
    await exitToShelf();
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('button[aria-label="Play Pizza Oven"]'))`),
      'return to shelf',
    );
    const warmStart = Date.now();
    await evalJs(`document.querySelector('button[aria-label="Play Pizza Oven"]').click()`);
    const pizzaPainted = await waitFor(
      () => telemetry.find((ev) => ev.game === 'pizza-oven' && ev.outcome === 'painted'),
      'Pizza Oven painted telemetry',
    );
    const warmMs = Date.now() - warmStart;
    durations.push(warmMs);
    const warmSound = await gameSound('pizza-oven');
    const extraAudioNetworkFetches = audioFetches.length - coldAudioFetches;
    // The HTTP cache alone could keep the server quiet, so the script's own counters must say CacheStorage did it.
    assertCheck(
      'warm-cross-game-cache',
      warmMs < SLO_P99_MS && (pizzaPainted.cached_count || 0) > 0 && extraAudioNetworkFetches === 0
        && warmSound.clips === ALL_CLIPS.length && warmSound.cacheHits === ALL_CLIPS.length && warmSound.networkFetches === 0,
      {warmMs, cache: pizzaPainted.cache, cached_count: pizzaPainted.cached_count, extraAudioNetworkFetches, warmSound},
    );

    // Scenario 2b: The shelf had both scripts here before the first tap, and Back returns to the shelf
    assertCheck('shared-scripts-once', scriptFetches.length === 2 && await evalJs(`Boolean(document.querySelector('.kids-warm'))`), {scriptFetches});
    await evalJs('history.back()');
    await waitFor(
      () => evalJs(`location.pathname === '/arcade/kids' && !document.querySelector('.kids-frame') && Boolean(document.querySelector('button[aria-label="Play Pizza Oven"]'))`),
      'Back to leave the game for the shelf',
    );

    // Scenario 2c: A new release with one new clip downloads that clip and nothing else it already had
    const before = {audio: audioFetches.length, scripts: scriptFetches.length, painted: telemetry.filter((ev) => ev.outcome === 'painted').length};
    release = NEXT_DIGEST;
    await cdp('Page.reload', {ignoreCache: false});
    await waitFor(() => evalJs(`Boolean(document.querySelector('button[aria-label="Play Dino Eggs"]'))`), 'shelf after the release');
    await sleep(600);
    await evalJs(`document.querySelector('button[aria-label="Play Dino Eggs"]').click()`);
    await waitFor(() => telemetry.filter((ev) => ev.outcome === 'painted').length > before.painted, 'Dino Eggs painted after the release');
    const nextSound = await gameSound('dino-eggs');
    const newAudio = audioFetches.slice(before.audio).map(({file}) => file);
    assertCheck(
      'release-downloads-only-changes',
      JSON.stringify(newAudio) === JSON.stringify([NEW_CLIP.file]) && scriptFetches.length === before.scripts
        && nextSound.cacheHits === ALL_CLIPS.length - 1,
      {newAudio, newScripts: scriptFetches.slice(before.scripts), nextSound},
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

    // Scenario 4: An outage longer than the automatic retry shows a photo code, and Try again opens the game
    await exitToShelf();
    await waitFor(
      () => evalJs(`Boolean(document.querySelector('button[aria-label="Play Bubble Pop"]'))`),
      'return to shelf for the outage check',
    );
    failSessions = 2;
    const paintedBefore = telemetry.filter((ev) => ev.game === 'bubble-pop' && ev.outcome === 'painted').length;
    // The last launch's ticket is still good, so only a reload makes the page ask for a new one.
    await cdp('Page.reload', {ignoreCache: false});
    await waitFor(
      () => evalJs(`document.querySelector('button[aria-label="Play Bubble Pop"]') && document.querySelector('.kids-launcher') ? true : null`),
      'shelf after reload',
    );
    await sleep(300);
    await evalJs(`document.querySelector('button[aria-label="Play Bubble Pop"]').click()`);
    const stamp = await waitFor(() => evalJs(`document.querySelector('.kids-notice .kids-incident')?.getAttribute('aria-label').slice(-12) || null`), 'photo code on the notice');
    const outage = await waitFor(
      () => telemetry.find((ev) => ev.game === 'bubble-pop' && ev.outcome === 'session_error'),
      'Bubble Pop session_error telemetry',
    );
    const decoded = decodePhotoCode(stamp);
    assertCheck(
      'photo-code-matches-report',
      decoded.ok && decoded.stage === 'connect' && decoded.errorClass === 'overloaded' && outage.photo_code === decoded.normalized
        && outage.trace.startsWith(decoded.tracePrefix) && traced(outage, 'POST /arcade/sessions')
        && /^CZ-\w{4}-\w{4}$/.test(stamp),
      {stamp, decoded, trace: outage.trace, request_id: outage.request_id},
    );
    await evalJs(`[...document.querySelectorAll('.kids-notice button')].find((button) => button.textContent === 'Try again').click()`);
    await waitFor(
      () => telemetry.filter((ev) => ev.game === 'bubble-pop' && ev.outcome === 'painted').length > paintedBefore,
      'Bubble Pop painted after Try again',
    );

    // Scenario 5: Mid-load browser reload emits reloaded/aborted telemetry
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
    assertCheck('zero-404s', notFound.length === 0, {notFound});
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
