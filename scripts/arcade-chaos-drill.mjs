#!/usr/bin/env node
/**
 * Breaks Cozy Arcade Kids on purpose, in real browsers, and proves that the child gets a way back and we get the evidence.
 *
 * Everything runs on 127.0.0.1: the built app, a made-up API, and the real Perf code (`infra/apps/perf-ingest` and
 * `projects/perf`) on an SQLite database in memory. No request leaves this computer. See docs/arcade-chaos-drills.md.
 *
 * Needs Node 24 and Chrome, and nothing from npm. WebKit, the engine of every browser on an iPad, needs Playwright, which
 * is looked for in the same places as in `arcade-browser-canary.mjs`. Without it the report says so.
 *
 * Usage:
 *   node scripts/arcade-chaos-drill.mjs --build [--engine chromium|webkit|both] [--drill 1,4] [--shots <dir>] [--json]
 *   node scripts/arcade-chaos-drill.mjs --dist <dir>    # a build that has a VITE_PERF_INGEST_URL
 */
import {spawn, spawnSync} from 'node:child_process';
import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {registerHooks} from 'node:module';
import {homedir, tmpdir} from 'node:os';
import {dirname, extname, join, relative, resolve, sep} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {USER, session} from '../projects/commons/web/e2e/arcade-pages-api.mjs';
import {parseTraceFromRequestId} from '../packages/cozy-perf/src/trace.mjs';
import {readQr} from '../projects/commons/web/src/perf/readQr.js';
import {findPlaywright, judgeFailureScreen} from './arcade-browser-canary.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = dirname(SCRIPT);
const ROOT = resolve(HERE, '..');
const WEB = join(ROOT, 'projects/commons/web');
const BACKEND = join(ROOT, 'projects/commons/backend/arcade');
const GAME_WEB = join(BACKEND, 'game_web');
const RUN_LIMIT_MS = 240_000;
const AT_ONCE = 3;
const ENGINES = {chromium: ['chromium'], webkit: ['webkit'], both: ['chromium', 'webkit']};
export const BUILD_ENV = {
  VITE_API_URL: 'http://127.0.0.1:8000', VITE_SUPABASE_URL: 'http://127.0.0.1:54321', VITE_SUPABASE_ANON_KEY: 'sb_publishable_ci_placeholder',
  VITE_PERF_INGEST_URL: 'http://127.0.0.1:8790/v1/events',
};
// What the web Dockerfile writes into index.html. A local build has none, and then its reports name no build.
const BUILD_SHA = 'c0a7ed5'.padEnd(40, '0');
const CHROMES = [
  process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};

class Unavailable extends Error {}

// ---------------------------------------------------------------------------------------------------------------------
// The real Perf service. Its files are TypeScript for a Worker, and Node 24 runs them once these few names resolve.

const WORKERS = `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`;
const SCHEMA_URL = pathToFileURL(join(ROOT, 'packages/cozy-perf/schema.json')).href;
let perfCode = null;

async function importPerf() {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === 'cloudflare:workers') return {url: 'chaos:workers', format: 'module', shortCircuit: true};
      if (name === '@cozy/app/worker') return next(pathToFileURL(join(ROOT, 'packages/cozy-app/src/worker.ts')).href, context);
      const bare = name.startsWith('.') && context.parentURL?.endsWith('.ts') && !extname(name);
      return next(bare ? `${name}.ts` : name, context);
    },
    load(url, context, next) {
      if (url === 'chaos:workers') return {format: 'module', source: WORKERS, shortCircuit: true};
      if (url === SCHEMA_URL) return {format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true};
      return next(url, context);
    },
  });
  try {
    // Workers have this and Node does not.
    crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
    const from = (file) => import(pathToFileURL(join(ROOT, file)).href);
    const [{default: worker}, {default: PerfDO}, {readLoadEvent}] = await Promise.all([
      from('infra/apps/perf-ingest/src/index.ts'), from('projects/perf/src/perf-do.ts'), from('projects/perf/src/contract.ts'),
    ]);
    return {worker, PerfDO, readLoadEvent};
  } finally {
    hooks.deregister();
  }
}

/** As much of a Durable Object's storage as Perf uses. An alarm never rings here, so nobody is paged. */
async function memoryStorage() {
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const kept = new Map();
  let alarm = null;
  return {
    kv: {get: (key) => kept.get(key), put: (key, value) => { kept.set(key, value); }},
    sql: {
      exec(sql, ...bindings) {
        if (sql.trim().replace(/;$/, '').includes(';')) {
          db.exec(sql);
          return {toArray: () => [], rowsWritten: 0};
        }
        const statement = db.prepare(sql);
        const reads = statement.columns().length > 0;
        const rows = reads ? statement.all(...bindings) : [];
        const rowsWritten = reads ? 0 : Number(statement.run(...bindings).changes);
        return {toArray: () => rows, one: () => rows[0], rowsWritten, [Symbol.iterator]: () => rows[Symbol.iterator]()};
      },
    },
    transactionSync(work) {
      db.exec('BEGIN');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at) => { alarm = at; },
  };
}

/** The pass that projects/commons/backend/cozy_perf/ticket.py gives to someone signed in. */
export function mintTicket(secret, user, expiresAt = Math.floor(Date.now() / 1000) + 86_400) {
  const player = createHmac('sha256', secret).update(user).digest('hex').slice(0, 16);
  const payload = Buffer.from(JSON.stringify({u: player, e: expiresAt})).toString('base64url');
  return {ticket: `pt1.${payload}.${createHmac('sha256', secret).update(`pt1.${payload}`).digest('base64url')}`, expires_at: expiresAt};
}

const VALID = {v: 1, id: '0'.repeat(16), at: 0, trace: '0'.repeat(16), stage: 'play', status: 'error'};

/** Perf counts an event it cannot read and says nothing more. A drill has to name the field that broke the contract. */
function wrongFields(event, read) {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return ['not an object'];
  const wrong = Object.entries(event).filter(([name, value]) => !read({...VALID, [name]: value})).map(([name]) => name);
  return wrong.length ? wrong : Object.keys(VALID).filter((name) => event[name] === undefined);
}

/** The real ingest Worker in front of the real Perf object. `beacons` is what came over the wire, before anything cleaned it. */
export async function openPerf(allowedOrigin) {
  const {worker, PerfDO, readLoadEvent} = await (perfCode ??= importPerf());
  const [secret, readKey] = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  const env = {
    PERF_APP: new PerfDO({storage: await memoryStorage(), getWebSockets: () => []}, {}),
    ALLOWED_ORIGINS: allowedOrigin, PERF_TICKET_SECRET: secret, PERF_CLI_READ_KEY: readKey,
  };
  const beacons = [];
  const read = async (path) => {
    const answer = await worker.fetch(new Request(`http://perf.test${path}`, {headers: {Authorization: `Bearer ${readKey}`}}), env);
    return answer.ok ? answer.json() : null;
  };
  return {
    beacons,
    ticket: (user) => mintTicket(secret, user),
    async receive({method, path, headers, body}) {
      const answer = await worker.fetch(new Request(`http://perf.test${path}`, {method, headers, ...(body.length && {body})}), env);
      if (method === 'POST') {
        const sent = JSON.parse(body.toString('utf8'));
        const {ticket, ...open} = sent;
        beacons.push({
          at: Date.now(), status: answer.status, signed: Boolean(ticket), raw: JSON.stringify(open), events: sent.events,
          wrong: sent.events.map((event) => (readLoadEvent(event) ? [] : wrongFields(event, readLoadEvent))).filter((names) => names.length),
        });
      }
      return answer;
    },
    code: (code) => read(`/v1/code/${code}`),
    events: async () => (await read('/v1/events?limit=100')).events,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// A build, and what it was built for.

const unquote = (text) => [...text.matchAll(/"([^"]*)"/g)].map(([, inside]) => inside).join('');

/** The policy that nginx gives the Kids page, and the addresses the build has inside. */
export function readBuild(files) {
  const page = files.get('/index.html')?.toString('utf8');
  if (!page) throw new Error('No index.html in this build. Run with --build, or pass --dist <dir>.');
  const perf = /<meta name="cozy-perf" content="(https?:[^"]+)"/.exec(page)?.[1];
  // Without the address the bundler drops the code that reports, so there is nothing left in such a build to test.
  if (!perf) throw new Error('This build has no VITE_PERF_INGEST_URL, so its failure reports were compiled out. Run with --build.');
  const line = files.get('/nginx.conf')?.toString('utf8').split('\n').find((each) => each.trim().startsWith('~*^/arcade(/kids)?/?$ '));
  const policy = line && unquote(line);
  if (!policy) throw new Error('No Kids page policy in the nginx.conf of this build.');
  const directive = (name) => policy.split(';').map((each) => each.trim().split(/\s+/)).find(([first]) => first === name) ?? [];
  const connect = directive('connect-src');
  const api = connect[2];
  const supabase = connect.find((each) => each.endsWith('/auth/v1/'))?.slice(0, -'/auth/v1/'.length);
  const players = directive('frame-src').filter((each) => each.endsWith('/arcade/w/')).map((each) => new URL(each).origin);
  const manifest = JSON.parse(files.get('/.vite/manifest.json') ?? '{}');
  const chunk = manifest['src/arcade/KidsArcade.jsx']?.file;
  if (!api || !supabase || !chunk) throw new Error('This build does not say where its API, its sign-in or its Kids chunk is.');
  return {files, policy, chunk: `/${chunk}`, perf, api, supabase, players: [...new Set(players)]};
}

export function readFiles(dist) {
  if (!existsSync(dist)) throw new Error(`${dist} is missing. Run with --build.`);
  const names = readdirSync(dist, {recursive: true, withFileTypes: true}).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return new Map(names.map((name) => [`/${relative(dist, name).split(sep).join('/')}`, readFileSync(name)]));
}

function makeBuild() {
  const out = mkdtempSync(join(tmpdir(), 'arcade-chaos-dist-'));
  const {status, stdout, stderr} = spawnSync('npm', ['run', 'build', '--', '--outDir', out, '--emptyOutDir'], {
    cwd: WEB, env: {...process.env, ...BUILD_ENV}, encoding: 'utf8', timeout: 180_000,
  });
  try {
    if (status !== 0) throw new Error(`The build failed: ${(stderr || stdout || '').trim().split('\n').slice(-3).join(' ')}`);
    return readFiles(out);
  } finally {
    rmSync(out, {recursive: true, force: true});
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// One game. The loading screen, the crash handling and the performance script around it are the real files.

// (module (func (export "tick") unreachable))
export const TRAP = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4, 116, 105, 99, 107, 0, 0, 10, 5, 1, 3, 0, 0, 11];

const GAME_JS = `(() => {
  const canvas = document.getElementById('stage');
  const gl = canvas.getContext('webgl');
  const tick = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(${JSON.stringify(TRAP)}))).exports.tick;
  let frame = 0;
  function draw() {
    if (!gl || gl.isContextLost()) return;
    frame += 1;
    gl.clearColor(0.45, 0.78, 0.72 + 0.1 * Math.sin(frame / 20), 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    requestAnimationFrame(draw);
  }
  // Each engine writes a frame in its own way, and so does what is added here.
  const framed = (stack, [name, url]) => stack + (/^ +at /m.test(stack) ? '\\n    at ' + name + ' (' + url + ')' : '\\n' + name + '@' + url);
  function moveDuck(text, frames = []) {
    const error = new TypeError(text);
    error.stack = frames.reduce(framed, error.stack.trimEnd());
    throw error;
  }
  function stepWorld(text, frames) { moveDuck(text, frames); }
  window.chaos = {
    throws(text, frames) { setTimeout(() => stepWorld(text, frames), 0); return true; },
    traps() { setTimeout(async function stepPhysics() { tick(); }, 0); return true; },
    losesGraphics() {
      const lose = gl && gl.getExtension('WEBGL_lose_context');
      if (lose) { lose.loseContext(); return 'WEBGL_lose_context'; }
      canvas.dispatchEvent(new Event('webglcontextlost'));
      return 'event only';
    },
  };
  cozyLoad.plan({warm: 2});
  cozyLoad.step('warm', 0.4, 'Filling the bath');
  setTimeout(() => { draw(); cozyLoad.step('warm', 1); cozyLoad.ready(); }, 150);
})();`;

function gamePage({id, title}, style) {
  const files = JSON.stringify({'game.js': GAME_JS.length}).replaceAll('"', '&quot;');
  const says = JSON.stringify(['Getting the toys', 'Setting them out', 'Nearly there']).replaceAll('"', '&quot;');
  // The markup of `screen` in projects/commons/backend/arcade/game_loading.py.
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="margin:0">
<div id="cozy-load" style="position:fixed;inset:0;z-index:2147483647;display:block"><template shadowrootmode="open"><style>${style}</style>
<div class="cozy-load" style="--load-from:#8FD3F0;--load-to:#D9F1F4;--load-accent:#EFA63A;--load-ink:#3B322B;--load-ring:#FFFDF7;--load-on:#2B211B"><div class="cozy-load-sky" aria-hidden="true"></div><div class="cozy-load-pops" aria-hidden="true"></div><div class="cozy-load-head"><p class="cozy-load-title">${title}</p>
<div class="cozy-load-bar" role="progressbar" aria-label="${title}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>
<p class="cozy-load-step"><span>Getting the toys</span><span class="cozy-load-dots" aria-hidden="true"><i></i><i></i><i></i></span><b>0%</b></p>
<p class="cozy-load-more" role="status"></p><button class="cozy-load-again" type="button" hidden>Try again</button></div></div></template></div>
<script src="cozy-load.js" data-game="${id}" data-later="0" data-blobs="{}" data-files="${files}" data-says="${says}"></script>
<canvas id="stage" width="320" height="240" style="width:100vw;height:100vh"></canvas>
<script src="game.js"></script><script type="module" async src="cozy-perf-auto.mjs?game=${id}"></script></body></html>`;
}

// The policy of a real game page, from the code that sends it.
function gamePolicy() {
  const source = readFileSync(join(BACKEND, 'routes.py'), 'utf8');
  const found = /^WEB_BUNDLE_CSP = \(\r?\n([\s\S]*?)\r?\n\)/m.exec(source)?.[1];
  if (!found?.includes("frame-ancestors 'none'")) throw new Error('WEB_BUNDLE_CSP is not where it was in routes.py');
  return unquote(found).replace('{relay}', '');
}

const GAMES = [['dino-eggs', 'Dino Eggs'], ['pizza-oven', 'Pizza Oven']].map(([id, title]) => ({
  id, title, kind: 'web_bundle', group: 'Kids', age_band: '1-3', frame_rates: [0],
}));

// ---------------------------------------------------------------------------------------------------------------------
// A world of its own for each drill, so that drills can run beside each other: app, API and Perf, each on its own port.

async function openWorld(build) {
  const state = {
    online: true, sessions: [], packages: [], missing: null, refused: 0, hits: [], asked: [], strays: [], loadReports: [], tickets: [],
  };
  const page = {style: readFileSync(join(GAME_WEB, 'cozy-load.css'), 'utf8'), policy: gamePolicy()};
  const gameFiles = new Map(readdirSync(GAME_WEB).filter((name) => /\.m?js$/.test(name)).map((name) => [name, readFileSync(join(GAME_WEB, name))]));
  gameFiles.set('game.js', GAME_JS);
  const signedIn = session();
  const servers = [];
  const serve = async (answer) => {
    const server = createServer((request, response) => {
      void (async () => {
        // No network means that nothing arrives, also from what a browser forgets to hold back.
        if (!state.online) return request.socket.destroy();
        const parts = [];
        for await (const part of request) parts.push(part);
        return answer(request, response, Buffer.concat(parts), new URL(request.url, 'http://chaos.test'));
      })().catch((error) => { state.strays.push(`server: ${error.message}`); response.destroy(); });
    });
    await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
  };

  const origins = {};
  let swaps = [];
  const local = (text) => swaps.reduce((all, [from, to]) => all.replaceAll(from, to), text);
  const rewritten = new Map();

  origins.app = await serve((request, response, _body, {pathname}) => {
    const send = (status, body, headers = {}) => response.writeHead(status, {
      'Content-Security-Policy': local(build.policy), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', ...headers,
    }).end(body);
    state.hits.push(`${request.method} ${pathname}`);
    // As on a server of the older release: gone for as long as this page lives, however often it asks.
    if (pathname === state.missing && state.hits.filter((hit) => hit === 'GET /arcade/kids').length < 2) {
      state.refused += 1;
      return send(404, 'not found');
    }
    const known = build.files.has(pathname);
    if (!known && pathname.startsWith('/assets/')) {
      state.strays.push(`404 ${pathname}`);
      return send(404, 'not found');
    }
    const name = known ? pathname : '/index.html';
    if (!rewritten.has(name)) {
      const body = build.files.get(name);
      const text = /\.(?:html|js|css)$/.test(name) && local(body.toString('utf8')).replace('<meta name="cozy-build" content=""', `<meta name="cozy-build" content="${BUILD_SHA}"`);
      rewritten.set(name, text || body);
    }
    const hashed = /-[\w-]{8}\.\w+$/.test(name) && name.startsWith('/assets/');
    return send(200, rewritten.get(name), {
      'Content-Type': TYPES[extname(name)] ?? 'application/octet-stream', 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
  });

  const perf = await openPerf(origins.app);
  origins.perf = await serve(async (request, response, body, {pathname}) => {
    const {origin = '', 'content-type': type = ''} = request.headers;
    const answer = await perf.receive({method: request.method, path: pathname, headers: {Origin: origin, 'Content-Type': type}, body});
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
  });

  origins.api = await serve((request, response, body, {pathname}) => {
    const {method} = request;
    const headers = {
      'Access-Control-Allow-Origin': origins.app, 'Access-Control-Allow-Headers': '*, Authorization, Content-Type', 'Access-Control-Allow-Methods': '*',
      'Access-Control-Expose-Headers': 'X-Request-ID', ...(request.headers['x-request-id'] && {'X-Request-ID': request.headers['x-request-id']}),
    };
    const json = (value, status = 200) => response.writeHead(status, {...headers, 'Content-Type': 'application/json'}).end(JSON.stringify(value));
    if (method === 'OPTIONS') return response.writeHead(204, headers).end();
    state.hits.push(`${method} ${pathname}`);
    const asked = (status = 200) => state.asked.push({pathname, status, trace: parseTraceFromRequestId(request.headers['x-request-id'])?.trace});
    if (pathname === '/health') return json({ok: true});
    if (pathname === '/fridge/library') return json({items: []});
    if (pathname.startsWith('/auth/v1/')) return json(pathname.endsWith('/user') ? USER : signedIn);
    if (pathname === '/account') return json({user_id: USER.id, display_name: 'Ann Example', email: USER.email});
    if (pathname === '/arcade/profile') return json({nickname: 'Ann', kids: {preset: 'all', muted: true, hold_to_exit: false, hidden_ids: []}});
    if (pathname === '/arcade/perf-ticket') return json(perf.ticket(USER.id));
    if (pathname === '/arcade/telemetry/load') {
      state.loadReports.push(body.toString('utf8'));
      return response.writeHead(204, headers).end();
    }
    if (pathname === '/arcade/package') {
      const status = state.packages.shift();
      asked(status);
      if (status) return json({detail: 'Bad gateway'}, status);
      return json({installed: true, can_install: false, version: 'a'.repeat(64), games: GAMES, covers: {}, recipes: [], coop_rooms: []});
    }
    if (pathname === '/arcade/sessions' && method === 'POST') {
      const status = state.sessions.shift();
      asked(status);
      if (status) return json({detail: 'Bad gateway'}, status);
      const {game} = JSON.parse(body.toString('utf8'));
      const ticket = `wl.${Buffer.from(JSON.stringify({g: game})).toString('base64url')}.${randomBytes(12).toString('base64url')}`;
      state.tickets.push(ticket);
      return json({kind: 'web_bundle', game, launch_url: `${origins.api}/arcade/w/${ticket}/`, expires_at: Math.floor(Date.now() / 1000) + 21_600});
    }
    const [ticket, name] = pathname.startsWith('/arcade/w/') ? pathname.slice('/arcade/w/'.length).split('/') : [];
    if (state.tickets.includes(ticket)) {
      const game = GAMES.find(({id}) => id === JSON.parse(Buffer.from(ticket.split('.')[1], 'base64url').toString('utf8')).g);
      const file = name ? gameFiles.get(name) : gamePage(game, page.style);
      if (file) {
        return response.writeHead(200, {
          'Content-Type': TYPES[extname(name)] ?? TYPES['.html'], 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin',
          ...(!name && {'Content-Security-Policy': page.policy.replace("frame-ancestors 'none'", `frame-ancestors ${origins.app}`)}),
        }).end(file);
      }
    }
    state.strays.push(`404 ${method} ${pathname.replace(ticket || '\0', '<ticket>')}`);
    return json({detail: 'Not found'}, 404);
  });
  // The longest first, because one address can begin with another.
  swaps = [[build.perf, `${origins.perf}/v1/events`], [build.supabase, origins.api], [build.api, origins.api], ...build.players.map((each) => [each, origins.api])]
    .sort(([a], [b]) => b.length - a.length);

  return {
    state, perf, origins, chunk: build.chunk,
    before: beforePage(origins.app, signedIn),
    count: (hit) => state.hits.filter((each) => each === hit).length,
    /** Everything that a page sent about a failure, as it was on the wire. */
    wire: () => [...perf.beacons.map(({raw}) => raw), ...state.loadReports],
    credentials: () => [signedIn.access_token, ...state.tickets],
    async close() {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Browsers.

const FAILURE = '.cozy-load.is-failed, .kids-incident, .kids-retry, [aria-label="Copy game report"], #root [role="alert"]';

// Before any script of a page: no hold on this computer's mouse, someone signed in, and a witness of every failure that was
// on the screen, however short, and of how long the page was empty. sessionStorage carries what it saw over a reload.
const beforePage = (app, signedIn) => `window.__fakePointerLock = true;
Element.prototype.requestPointerLock = async () => {};
if (window === window.top && location.origin === ${JSON.stringify(app)}) {
  localStorage.getItem('sb-127-auth-token') ?? localStorage.setItem('sb-127-auth-token', ${JSON.stringify(JSON.stringify(signedIn))});
  const seen = {documents: 0, failures: [], blankMs: 0, told: [], ...JSON.parse(sessionStorage.getItem('chaos.seen'))};
  const keep = () => sessionStorage.setItem('chaos.seen', JSON.stringify(seen));
  seen.documents += 1;
  keep();
  new MutationObserver(() => {
    const failure = document.querySelector(${JSON.stringify(FAILURE)});
    const words = failure && (failure.textContent || failure.className).slice(0, 80);
    if (words && !seen.failures.includes(words)) { seen.failures.push(words); keep(); }
  }).observe(document, {childList: true, subtree: true, attributes: true, attributeFilter: ['class']});
  let shownAt = null;
  setInterval(() => {
    const root = document.getElementById('root');
    if (!root) return;
    if (root.childElementCount) { shownAt = performance.now(); return; }
    const blank = performance.now() - (shownAt ??= performance.now());
    if (blank > seen.blankMs) { seen.blankMs = Math.round(blank); keep(); }
  }, 25);
  window.addEventListener('message', ({data}) => { if (data?.type === 'cozy-game-failed') { seen.told.push(data); keep(); } });
}`;

const cleanups = new Set();
process.on('exit', () => { for (const clean of cleanups) clean(); });

async function openChromium() {
  const chrome = CHROMES.find((path) => existsSync(path));
  if (!chrome) throw new Unavailable('Chrome was not found. Set CHROME_PATH.');
  const profile = mkdtempSync(join(tmpdir(), 'arcade-chaos-'));
  // Arcade reports nothing from a browser that says it is automated, and the drill reads those reports on loopback.
  const child = spawn(chrome, [
    '--headless=new', '--disable-blink-features=AutomationControlled', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--enable-unsafe-swiftshader', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
  ], {stdio: ['ignore', 'ignore', 'pipe']});
  const clean = () => { child.kill('SIGKILL'); rmSync(profile, {recursive: true, force: true, maxRetries: 3}); };
  cleanups.add(clean);
  const address = await new Promise((done, failed) => {
    let log = '';
    const timer = setTimeout(failed, 20_000, new Error('Chrome did not start'));
    child.stderr.on('data', (data) => {
      log += data;
      const found = /ws:\/\/\S+/.exec(log);
      if (found) { clearTimeout(timer); done(found[0]); }
    });
    child.once('exit', () => { clearTimeout(timer); failed(new Error('Chrome closed early')); });
  });
  const socket = new WebSocket(address);
  await new Promise((done, failed) => { socket.onopen = done; socket.onerror = failed; });
  let last = 0;
  const waiting = new Map();
  const tabs = new Set();
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (!message.id) {
      for (const hear of tabs) hear(message);
      return;
    }
    const call = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) call?.failed(new Error(message.error.message));
    else call?.done(message.result);
  };
  const send = (method, params = {}, sessionId = undefined) => new Promise((done, failed) => {
    const id = ++last;
    const timer = setTimeout(() => { waiting.delete(id); failed(new Error(`${method} did not answer`)); }, 20_000);
    const end = (then) => (value) => { clearTimeout(timer); then(value); };
    waiting.set(id, {done: end(done), failed: end(failed)});
    socket.send(JSON.stringify({id, method, params, sessionId}));
  });
  const {product} = await send('Browser.getVersion');

  async function openTab(browserContextId, {before, api}) {
    const {targetId} = await send('Target.createTarget', {url: 'about:blank', browserContextId, newWindow: true});
    const {sessionId: top} = await send('Target.attachToTarget', {targetId, flatten: true});
    const [sessions, contexts] = [new Set([top]), new Map()];
    let crashed = null;
    // A frame can get a process of its own, and then it is a target of its own.
    const wire = async (id) => {
      await Promise.all([
        send('Page.enable', {}, id), send('Runtime.enable', {}, id), send('Network.enable', {}, id),
        send('Page.addScriptToEvaluateOnNewDocument', {source: before}, id),
        send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: true, flatten: true}, id),
      ].map((call) => call.catch(() => {})));
      await send('Runtime.runIfWaitingForDebugger', {}, id).catch(() => {});
    };
    const hear = ({method, params, sessionId: id}) => {
      if (!sessions.has(id)) return;
      if (method === 'Target.attachedToTarget') { sessions.add(params.sessionId); void wire(params.sessionId); }
      if (method === 'Runtime.executionContextCreated') contexts.set(`${id} ${params.context.id}`, {id, context: params.context});
      if (method === 'Runtime.executionContextDestroyed') contexts.delete(`${id} ${params.executionContextId}`);
      if (method === 'Runtime.executionContextsCleared') for (const [key, each] of contexts) if (each.id === id) contexts.delete(key);
      if (method === 'Inspector.targetCrashed') crashed?.();
    };
    tabs.add(hear);
    await wire(top);
    await send('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 2, mobile: true}, top);
    const run = async (expression, id = top, contextId = undefined) => {
      const {result, exceptionDetails: wrong} = await send('Runtime.evaluate', {expression, contextId, returnByValue: true, awaitPromise: true}, id);
      if (wrong) throw new Error(wrong.exception?.description || wrong.text);
      return result.value;
    };
    const mouse = (type, x, y) => send('Input.dispatchMouseEvent', {type, x, y, button: 'left', clickCount: 1}, top);
    return {
      js: (expression) => run(expression),
      async frame(expression) {
        const game = [...contexts.values()].findLast(({context}) => context.origin === api);
        if (!game) throw new Error('no game page');
        return run(expression, game.id, game.context.id);
      },
      goto: (url) => send('Page.navigate', {url}, top),
      offline: (offline) => Promise.all([...sessions].map((id) => send('Network.emulateNetworkConditions', {offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1}, id).catch(() => {}))),
      async click(x, y) { await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); },
      picture: async () => Buffer.from((await send('Page.captureScreenshot', {format: 'png'}, top)).data, 'base64'),
      async close() { tabs.delete(hear); await send('Target.closeTarget', {targetId}).catch(() => {}); },
      async kill() {
        const died = new Promise((done) => { crashed = done; });
        void send('Page.crash', {}, top).catch(() => {});
        await Promise.race([died, sleep(5000).then(() => { throw new Error('the renderer did not crash'); })]);
        await this.close();
        return 'renderer crash';
      },
    };
  }
  return {
    version: product,
    async visitor(world) {
      const {browserContextId} = await send('Target.createBrowserContext');
      return {
        tab: () => openTab(browserContextId, {before: world.before, api: world.origins.api}),
        close: () => send('Target.disposeBrowserContext', {browserContextId}).catch(() => {}),
      };
    },
    async close() {
      const gone = new Promise((done) => { child.once('exit', done); });
      await send('Browser.close').catch(() => child.kill());
      await Promise.race([gone, sleep(3000)]);
      cleanups.delete(clean);
      clean();
    },
  };
}

async function openWebkit() {
  const playwright = findPlaywright([process.env.COZY_PLAYWRIGHT, process.cwd(), HERE, join(homedir(), 'Library/Application Support/Cozy Commons/Arcade Watch')]);
  if (!playwright) throw new Unavailable('Playwright is not installed: npm i playwright && npx playwright install webkit');
  if (!existsSync(playwright.webkit.executablePath())) throw new Unavailable('WebKit is not installed: npx playwright install webkit');
  // What is not on this computer goes to a proxy that is not there. Playwright's own request routing would turn the cache off.
  const browser = await playwright.webkit.launch({proxy: {server: 'http://127.0.0.1:9', bypass: '127.0.0.1'}});
  return {
    version: `WebKit ${browser.version()}`,
    async visitor(world) {
      const context = await browser.newContext({viewport: {width: 390, height: 844}, deviceScaleFactor: 2, isMobile: true, hasTouch: true});
      // WebKit has no switch for what Chrome's `AutomationControlled` turns off.
      await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', {get: () => false}));
      await context.addInitScript(world.before);
      const tab = async () => {
        await context.setOffline(false);
        const page = await context.newPage();
        return {
          js: (expression) => page.evaluate(expression),
          async frame(expression) {
            const game = page.frames().findLast((each) => each.url().startsWith(`${world.origins.api}/arcade/w/`));
            if (!game) throw new Error('no game page');
            return game.evaluate(expression);
          },
          goto: (url) => page.goto(url, {waitUntil: 'commit'}),
          offline: (offline) => context.setOffline(offline),
          click: (x, y) => page.mouse.click(x, y),
          picture: () => page.screenshot(),
          close: () => page.close(),
          // Playwright cannot crash WebKit, and closing a tab is a clean end that takes the note back. So the tab closes, and
          // the note goes back as the crash would have left it.
          async kill() {
            const note = await page.evaluate(`localStorage.getItem('cozy-kids-playing')`);
            await page.close();
            await context.addInitScript(`if (window === window.top && location.origin === ${JSON.stringify(world.origins.app)} && !sessionStorage.getItem('chaos.note')) {
              sessionStorage.setItem('chaos.note', '1');
              localStorage.setItem('cozy-kids-playing', ${JSON.stringify(note)});
            }`);
            return 'note kept';
          },
        };
      };
      return {tab, close: () => context.close()};
    },
    close: () => browser.close(),
  };
}

const OPEN = {chromium: openChromium, webkit: openWebkit};

// ---------------------------------------------------------------------------------------------------------------------
// The drills.

async function until(look, label, limitMs = 15_000) {
  let wrong = null;
  for (const end = Date.now() + limitMs; Date.now() < end; await sleep(60)) {
    try {
      const found = await look();
      if (found) return found;
    } catch (error) {
      wrong = error;
    }
  }
  throw new Error(`timed out waiting for ${label}${wrong ? ` (${wrong.message.split('\n')[0].slice(0, 160)})` : ''}`);
}

const middleOf = (find) => `(() => {
  const button = ${find};
  const at = button?.getBoundingClientRect();
  const [x, y] = at ? [at.left + at.width / 2, at.top + at.height / 2] : [];
  return at?.width && button.contains(document.elementFromPoint(x, y)) ? {x, y} : null;
})()`;
const LAUNCHER_BUTTONS = `(() => [...document.querySelectorAll('.kids-launcher button')].map((button) => {
  const at = button.getBoundingClientRect();
  const [x, y] = [at.left + at.width / 2, at.top + at.height / 2];
  return at.width && button.contains(document.elementFromPoint(x, y)) ? {label: button.getAttribute('aria-label'), x, y} : null;
}).filter(Boolean))()`;
const findButton = (tab, label) => async () => (await tab.js(LAUNCHER_BUTTONS)).find((each) => each.label === label) ?? null;
const TRY_AGAIN = middleOf(`[...document.querySelectorAll('.kids-stage .is-failed button, .kids-notice button')].find((each) => each.textContent.trim() === 'Try again')`);
const PLAYING = `Boolean(document.querySelector('iframe.kids-frame') && !document.querySelector('.kids-stage .cozy-load') && localStorage.getItem('cozy-kids-playing'))`;
const SCREEN = `(() => {
  const screen = document.querySelector('.kids-stage .cozy-load.is-failed') ?? document.querySelector('.kids-notice');
  const svg = screen?.querySelector('.kids-incident svg');
  if (!svg) return null;
  const {width, height} = svg.getBoundingClientRect();
  return {
    label: svg.closest('button').getAttribute('aria-label'), width, height, viewBox: svg.getAttribute('viewBox'),
    d: svg.querySelector('path').getAttribute('d'), words: screen.innerText,
  };
})()`;
const SEEN = `JSON.parse(sessionStorage.getItem('chaos.seen'))`;
const OUTBOX = `[].concat(JSON.parse(localStorage.getItem('cozy.perf.outbox.v1')) ?? [])`;
const TECHNICAL = /error|exception|undefined|null|https?:|stack|webgl|wasm/i;

/** Reads the picture on the screen as a phone would. */
export function decodeQr({viewBox, d}) {
  return readQr({getAttribute: () => viewBox, querySelector: () => ({getAttribute: () => d})});
}

const FAKE_JWT = [{alg: 'HS256'}, {sub: 'kid'}].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + '.madeUpSignature0123456789';
/** All made up. `needle` is the part that must never be seen again, and `mark` is what stands in its place. */
export const SECRETS = [
  {what: 'token', text: `Bearer ${FAKE_JWT}`, needle: FAKE_JWT.slice(0, 16), mark: '<secret>'},
  {what: 'ticket', text: '/arcade/w/wl.SUPERSECRET123456/', needle: 'SUPERSECRET', mark: '<ticket>'},
  {what: 'email', text: 'kid@example.com', needle: 'kid@example', mark: '<email>'},
  {what: 'address', text: '192.168.1.42', needle: '192.168.1', mark: '<ip>'},
  {what: 'user', text: '/Users/casey/secret.js', needle: 'casey', mark: '<user>'},
];
export const leaksIn = (text, needles = SECRETS.map(({needle}) => needle)) => needles.filter((needle) => String(text).includes(needle));

/** Opens the shelf, taps a game with the mouse and waits until it plays. */
async function openShelf(tab, world) {
  await tab.goto(`${world.origins.app}/arcade/kids`);
  await until(findButton(tab, 'Play Dino Eggs'), 'the Kids shelf', 25_000);
}
async function tap(tab, where, label) {
  const {x, y} = await until(typeof where === 'function' ? where : () => tab.js(where), `${label} to be free to tap`);
  await tab.click(x, y);
}
/** Waits for the first picture too. A game that breaks before it sends one more report with the same code, which Perf keeps. */
async function untilPlaying(tab, world, what) {
  await until(() => tab.js(PLAYING), what, 20_000);
  await until(async () => {
    const trace = await tab.js(`JSON.parse(localStorage.getItem('cozy-kids-playing'))?.trace`);
    return trace && (await world.perf.events()).some((event) => event.trace === trace && event.outcome === 'painted');
  }, `${what} and show its first picture`);
}
async function play(tab, world, label = 'Play Dino Eggs') {
  await tap(tab, findButton(tab, label), label);
  await untilPlaying(tab, world, 'the game to play');
}

/** The screen a child sees after a failure: friendly words, a button that works, and a QR code that a machine reads. */
async function readFailure({tab, check, shot}, name) {
  const seen = await until(() => tab.js(SCREEN), `the failure screen of ${name}`, 12_000);
  const again = await until(() => tab.js(TRY_AGAIN), 'Try again to be free to tap', 5000).catch(() => null);
  const now = await tab.js(SCREEN) ?? seen;
  await shot(name);
  const wrong = judgeFailureScreen({...now, again: Boolean(again)}, readQr);
  check(`${name}: Try again can be tapped and the QR code can be scanned`, !wrong, wrong ?? undefined);
  check(`${name}: the words are for a child`, /try again/i.test(now.words) && !TECHNICAL.test(now.words), now.words.replace(/\s+/g, ' ').trim());
  const qr = decodeQr(now);
  return {qr, code: qr.split(' ')[0]};
}

/** What `cozy perf code <code>` would show, from Perf's own lookup route. */
async function readDossier({world, check}, name, code, wanted) {
  const events = await until(async () => {
    const found = (await world.perf.code(code))?.events.filter((event) => event.photo_code === code);
    return found?.length ? found : null;
  }, `the report of ${code}`);
  const [event] = events;
  const {forensics = {}} = event;
  check(`${name}: the decoded code finds one signed report`, events.length === 1 && event.verified, {code, reports: events.length, verified: event.verified});
  check(`${name}: it says what broke`, wanted.detail.test(forensics.error_detail ?? ''), forensics.error_detail ?? null);
  if (wanted.stack) check(`${name}: it has the stack`, wanted.stack.test(forensics.stack ?? ''), forensics.stack ?? null);
  check(`${name}: it has the steps before`, forensics.breadcrumbs?.length >= 3 && forensics.breadcrumbs.some((line) => wanted.crumb.test(line)), forensics.breadcrumbs ?? null);
  check(`${name}: it has the device and the build`, /^\d+x\d+ dpr=/.test(forensics.device ?? '') && event.build === BUILD_SHA, {device: forensics.device, build: event.build});
  return event;
}

async function offlineFailure(drill) {
  const {visitor, world, check, evidence} = drill;
  const tab = drill.tab = await visitor.tab();
  await openShelf(tab, world);
  await until(() => tab.js(`${OUTBOX}.length === 0`), 'the shelf report to leave');
  const before = world.perf.beacons.length;
  world.state.online = false;
  await tab.offline(true);
  await tap(tab, findButton(tab, 'Play Dino Eggs'), 'Play Dino Eggs');
  const {qr, code} = await readFailure(drill, 'offline');
  const held = await until(async () => (await tab.js(OUTBOX)).find((event) => event.photo_code === code), 'the report to be kept');
  check('the report waits on the device', held.photo_code === code && world.perf.beacons.length === before, {photo_code: held.photo_code, sent: world.perf.beacons.length - before});
  await tab.close();

  const back = drill.tab = await visitor.tab();
  const reconnectedAt = Date.now();
  world.state.online = true;
  await openShelf(back, world);
  const event = await readDossier(drill, 'offline', code, {detail: /^TypeError: /, crumb: /failed:offline/});
  check('it was made before the network came back', Date.parse(event.at) < reconnectedAt && event.error_class === 'offline' && event.outcome === 'session_error',
    {at: event.at, reconnected: new Date(reconnectedAt).toISOString(), error_class: event.error_class, outcome: event.outcome});
  await until(() => back.js(`${OUTBOX}.length === 0`), 'the outbox to be empty');
  await drill.shot('reconnected');
  Object.assign(evidence, {qr, code, forensics: event.forensics});
}

async function midPlayCrashes(drill) {
  const {visitor, world, check, evidence} = drill;
  const tab = drill.tab = await visitor.tab();
  await openShelf(tab, world);
  await play(tab, world);
  const crashes = [
    ['error', `chaos.throws('duck.quack is not a function')`, {detail: /^TypeError: duck\.quack is not a function game\.js:\d+:\d+/, stack: /moveDuck[\s\S]*stepWorld/, crumb: /error:TypeError/}],
    ['wasm-trap', 'chaos.traps()', {detail: /^RuntimeError: .*unreachable/i, stack: /stepPhysics|wasm-function/, crumb: /rejection:RuntimeError/}],
    // No code runs when the graphics go, so this one has no stack.
    ['graphics-lost', 'chaos.losesGraphics()', {detail: /webgl-lost/, crumb: /webgl-lost/}],
  ];
  for (const [name, breakIt, wanted] of crashes) {
    const how = await tab.frame(breakIt);
    const {qr, code} = await readFailure(drill, name);
    const event = await readDossier(drill, name, code, wanted);
    check(`${name}: it counts as a crash during play`, event.stage === 'play' && event.error_class === 'game_error' && event.outcome === 'stuck', {stage: event.stage, error_class: event.error_class, outcome: event.outcome});
    evidence[name] = {qr, ...(typeof how === 'string' && {how}), forensics: event.forensics};
    await tap(tab, TRY_AGAIN, 'Try again');
    await untilPlaying(tab, world, `the game to play again after ${name}`);
  }
  check('Try again opened the game after each crash', true, {launches: world.count('POST /arcade/sessions')});
}

async function killedTab(drill) {
  const {visitor, world, check, evidence} = drill;
  const killed = async () => (await world.perf.events()).filter((event) => event.outcome === 'killed');
  let tab = drill.tab = await visitor.tab();
  await openShelf(tab, world);
  await play(tab, world);
  // A page that ends the normal way must not look like a crash.
  await tab.goto('about:blank');
  await openShelf(tab, world);
  await until(() => tab.js(`${OUTBOX}.length === 0`), 'the reports of the second visit to leave');
  check('a clean end is not a crash', (await killed()).length === 0 && !await tab.js(`localStorage.getItem('cozy-kids-playing')`));

  await play(tab, world);
  // Long enough for the browser to write the note down.
  await sleep(1200);
  await drill.shot('before-the-kill');
  const how = await tab.kill();
  tab = drill.tab = await visitor.tab();
  await openShelf(tab, world);
  const [event] = await until(async () => { const found = await killed(); return found.length ? found : null; }, 'the report of the killed game');
  await sleep(300);
  check('the next visit reports it once', (await killed()).length === 1, {how});
  check('it says that the device ended the game', event.forensics?.error_detail?.startsWith('oom_or_kill:') && event.stage === 'play' && event.game === 'dino-eggs', event.forensics?.error_detail);
  check('it says how long the game was played', event.evidence?.play_ms >= 0, event.evidence?.play_ms);
  Object.assign(evidence, {how, play_ms: event.evidence.play_ms, forensics: event.forensics});
}

async function missingChunk(drill) {
  const {visitor, world, check, evidence} = drill;
  world.state.missing = world.chunk;
  const tab = drill.tab = await visitor.tab();
  await openShelf(tab, world);
  const seen = await tab.js(SEEN);
  await drill.shot('recovered');
  const asked = world.count(`GET ${world.chunk}`);
  check('the chunk was missing and then came', world.state.refused > 0 && asked > world.state.refused, {chunk: world.chunk, asked, refused: world.state.refused});
  check('the page loaded itself again, once', seen.documents === 2, {documents: seen.documents});
  check('nobody saw a failure or an empty page', seen.failures.length === 0 && seen.blankMs < 1000, {failures: seen.failures, blank_ms: seen.blankMs});
  const events = await until(async () => { const found = (await world.perf.events()).filter(({stage}) => stage === 'chunk'); return found.length ? found : null; }, 'the report of the missing chunk');
  check('it is told as a retry and not as a failure', events.every((event) => event.status === 'retry' && event.error_class === 'chunk_load' && !event.photo_code), events.map(({status, error_class: kind}) => `${status} ${kind}`));
  await play(tab, world);
  check('the game opens after it', true);
  Object.assign(evidence, {chunk: world.chunk, documents: seen.documents, blank_ms: seen.blankMs});
}

/** The load that got the 502 asks once more and gets its answer. The shelf can load twice when sign-in settles, so the trace tells them apart. */
async function askedAgain({world, check}, who, pathname) {
  const ofBrokenLoad = () => {
    const all = world.state.asked.filter((each) => each.pathname === pathname);
    const {trace} = all.find(({status}) => status === 502) ?? {};
    return all.filter((each) => each.trace === trace).map(({status}) => status);
  };
  await until(() => ofBrokenLoad().length > 1, `${who} to ask again after a 502`);
  check(`${who} asked again after a 502`, ofBrokenLoad().join() === '502,200', {answers: ofBrokenLoad()});
}

async function badGateway(drill) {
  const {visitor, world, check, evidence} = drill;
  world.state.packages.push(502);
  world.state.sessions.push(502);
  const tab = drill.tab = await visitor.tab();
  await openShelf(tab, world);
  await askedAgain(drill, 'the shelf', '/arcade/package');
  await play(tab, world);
  // The loading screen of the game fades out first.
  await sleep(700);
  await drill.shot('playing');
  const seen = await tab.js(SEEN);
  await askedAgain(drill, 'the game', '/arcade/sessions');
  check('the child saw no failure and no reload', seen.failures.length === 0 && seen.documents === 1, {failures: seen.failures, documents: seen.documents});
  const events = await until(async () => { const found = await world.perf.events(); return found.some(({outcome, game}) => outcome === 'painted' && game === 'dino-eggs') ? found : null; }, 'the report of the good load');
  const bad = events.filter(({status, photo_code: code}) => status !== 'ready' || code);
  check('Perf has a good load and no failure', bad.length === 0, events.map(({game, outcome}) => `${game} ${outcome}`));
  Object.assign(evidence, {asked: world.state.asked, failures_seen: 0});
}

async function secretScrubbing(drill) {
  const {visitor, world, check, evidence} = drill;
  const tab = drill.tab = await visitor.tab();
  await openShelf(tab, world);
  await play(tab, world);
  const said = `Load failed ${SECRETS.map(({text}) => text).join(' ')}`;
  await tab.frame(`console.error(${JSON.stringify(`sync ${said}`)})`);
  await sleep(300);
  const frames = [['sync', `file://${SECRETS[4].text}:4:2`], ['send', `http://${SECRETS[3].text}${SECRETS[1].text}net.js?token=${FAKE_JWT}:9:1`]];
  await tab.frame(`chaos.throws(${JSON.stringify(said)}, ${JSON.stringify(frames)})`);
  const {qr, code} = await readFailure(drill, 'secrets');
  const event = await readDossier(drill, 'secrets', code, {detail: /^TypeError: Load failed/, stack: /moveDuck[\s\S]*<user>[\s\S]*<ticket>/, crumb: /console\.error:sync/});
  const {told, failures} = await tab.js(SEEN);
  const places = {
    'the message from the game': JSON.stringify(told), 'what went to Perf and the API': world.wire().join('\n'), 'the report in Perf': JSON.stringify(event),
    'the QR code': qr, 'the screen': `${failures.join('\n')}\n${await tab.js('document.body.innerText')}`, 'the storage of the page': await tab.js('JSON.stringify(Object.entries(localStorage).filter(([key]) => !key.startsWith("sb-")))'),
  };
  check('the game did say it', told.length === 1);
  for (const [place, text] of Object.entries(places)) check(`no secret in ${place}`, leaksIn(text).length === 0, leaksIn(text).length ? leaksIn(text) : undefined);
  const sent = world.perf.beacons.flatMap(({events}) => events).find((each) => each.photo_code === code);
  for (const {what, mark} of SECRETS) check(`the ${what} was replaced before it left the device`, sent.error_detail.includes(mark), mark);
  Object.assign(evidence, {qr, sent: {error_detail: sent.error_detail, stack: sent.stack, breadcrumbs: sent.breadcrumbs}});
}

export const DRILLS = [
  ['offline-outbox', 'Offline failure, QR code, reconnect and report', offlineFailure],
  ['mid-play-crash', 'Script error, WebAssembly trap and lost graphics during play', midPlayCrashes],
  ['killed-tab', 'The device closes the tab during play', killedTab],
  ['missing-chunk', 'A lazy chunk is missing during a release', missingChunk],
  ['bad-gateway', 'The API answers 502 once', badGateway],
  ['secret-scrubbing', 'A crash full of secrets', secretScrubbing],
];

async function runDrill(number, engine, browser, build, shots) {
  const [name, title, work] = DRILLS[number - 1];
  const began = Date.now();
  const report = {drill: number, name, title, status: 'ok', ms: 0, checks: [], evidence: {}, shots: []};
  const check = (what, ok, detail) => {
    report.checks.push({check: what, ok: Boolean(ok), ...(detail !== undefined && {detail})});
    if (!ok) throw new Error(what);
  };
  const world = await openWorld(build);
  const drill = {world, check, evidence: report.evidence, tab: null, visitor: null};
  drill.shot = async (label) => {
    if (!shots) return;
    const file = join(shots, `${engine}-${number}-${label}.png`);
    await writeFile(file, await drill.tab.picture());
    report.shots.push(file);
  };
  try {
    drill.visitor = await browser.visitor(world);
    await work(drill);
    const {beacons} = world.perf;
    const wrong = beacons.flatMap((beacon) => beacon.wrong);
    check('every event keeps to the contract', beacons.length > 0 && !wrong.length && beacons.every(({status}) => status === 200),
      {beacons: beacons.length, events: beacons.flatMap(({events}) => events).length, wrong, statuses: [...new Set(beacons.map(({status}) => status))]});
    check('no sign-in token or launch ticket was sent with a report', leaksIn(world.wire().join('\n'), world.credentials()).length === 0);
    check('the made-up API was asked nothing it does not know', world.state.strays.length === 0, world.state.strays.length ? world.state.strays : undefined);
  } catch (error) {
    report.status = 'failed';
    report.error = error.message.slice(0, 300);
    await drill.shot('failed').catch(() => {});
    if (world.state.strays.length) report.strays = world.state.strays;
  } finally {
    await drill.visitor?.close().catch(() => {});
    await world.close();
  }
  report.ms = Date.now() - began;
  return report;
}

async function runEngine(engine, numbers, build, shots) {
  let browser;
  try {
    browser = await OPEN[engine]();
  } catch (error) {
    return {status: error instanceof Unavailable ? 'not covered' : 'failed', error: error.message, drills: []};
  }
  const drills = [];
  try {
    const waiting = [...numbers];
    await Promise.all(Array.from({length: AT_ONCE}, async () => {
      for (let number = waiting.shift(); number; number = waiting.shift()) drills.push(await runDrill(number, engine, browser, build, shots));
    }));
  } finally {
    await browser.close().catch(() => {});
  }
  drills.sort((a, b) => a.drill - b.drill);
  return {status: drills.every(({status}) => status === 'ok') ? 'ok' : 'failed', browser: browser.version, drills};
}

/** `partial`: what ran passed, and an engine is not on this computer. */
export function judge(engines) {
  const states = Object.values(engines).map(({status}) => status);
  if (states.includes('failed')) return 'failed';
  if (!states.includes('ok')) return 'unknown';
  return states.includes('not covered') ? 'partial' : 'ok';
}

export function readFlags(args) {
  const {values} = parseArgs({args, options: {
    engine: {type: 'string', default: 'both'}, drill: {type: 'string'}, dist: {type: 'string'}, shots: {type: 'string'},
    build: {type: 'boolean', default: false}, json: {type: 'boolean', default: false},
  }});
  const engines = Object.hasOwn(ENGINES, values.engine) ? ENGINES[values.engine] : null;
  if (!engines) throw new Error('--engine must be chromium, webkit or both');
  if (values.build && values.dist) throw new Error('Use --build or --dist, not both');
  const all = DRILLS.map((_, at) => at + 1);
  const numbers = values.drill ? values.drill.split(',').map(Number) : all;
  if (!numbers.every((number) => all.includes(number))) throw new Error(`--drill takes numbers from 1 to ${all.length}`);
  return {...values, engines, numbers: [...new Set(numbers)]};
}

function print({status, ms, engines}) {
  const lines = Object.entries(engines).flatMap(([engine, {status: state, browser, error, drills}]) => [
    `${engine} ${browser ?? ''} ${state}${error ? `: ${error}` : ''}`,
    ...drills.flatMap((drill) => [
      `  ${drill.status === 'ok' ? 'ok    ' : 'FAILED'} ${drill.drill} ${drill.title} (${drill.checks.length} checks, ${(drill.ms / 1000).toFixed(1)} s)${drill.error ? `: ${drill.error}` : ''}`,
      ...drill.checks.filter(({ok}) => !ok).map(({check, detail}) => `           ${check}: ${JSON.stringify(detail)}`),
    ]),
  ]);
  process.stdout.write(`${lines.join('\n')}\n${status} in ${(ms / 1000).toFixed(1)} s\n`);
}

async function main() {
  const flags = readFlags(process.argv.slice(2));
  const build = readBuild(flags.build ? makeBuild() : readFiles(resolve(flags.dist ?? join(WEB, 'dist'))));
  const shots = flags.shots && resolve(flags.shots);
  if (shots) await mkdir(shots, {recursive: true});
  const began = Date.now();
  setTimeout(() => {
    process.stdout.write(`${JSON.stringify({status: 'failed', error: 'the run took too long'})}\n`);
    process.exit(1);
  }, RUN_LIMIT_MS).unref();
  const found = await Promise.all(flags.engines.map(async (engine) => [engine, await runEngine(engine, flags.numbers, build, shots)]));
  const engines = Object.fromEntries(found);
  const report = {status: judge(engines), ms: Date.now() - began, engines};
  if (flags.json) process.stdout.write(`${JSON.stringify(report)}\n`);
  else print(report);
  process.exitCode = ['ok', 'partial'].includes(report.status) ? 0 : 1;
}

// Node follows links for import.meta.url but not for argv, and a run that does nothing would look like a pass.
if (process.argv[1] && realpathSync(process.argv[1]) === SCRIPT) {
  main().catch((error) => {
    process.stdout.write(`${JSON.stringify({status: 'failed', error: error.message})}\n`);
    process.exit(1);
  });
}
