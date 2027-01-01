// Runs the built site in a real Chrome over its DevTools protocol, with no dependencies.
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {extname, join, normalize} from 'node:path';
import {fileURLToPath} from 'node:url';

// CI can reuse the budget-checked bundle. Only the in-memory responses get loopback URLs.
const REUSE_BUILD = process.env.COZY_E2E_REUSE_BUILD === '1';
const BUILT_FOR = REUSE_BUILD
  ? [process.env.VITE_API_URL, process.env.VITE_SUPABASE_URL]
  : ['http://127.0.0.1:8000', 'http://127.0.0.1:54321'];
if (REUSE_BUILD && !BUILT_FOR.every(url => /^https:\/\/[a-z0-9.-]+\.invalid$/.test(url))) {
  throw new Error('Reusing a CI build requires synthetic API and Supabase origins.');
}
const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2'};
const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const ASSETS = join(DIST, 'assets');
const BUILD_ENV = {
  VITE_API_URL: BUILT_FOR[0],
  VITE_SUPABASE_URL: BUILT_FOR[1],
  VITE_SUPABASE_ANON_KEY: 'sb_publishable_ci_placeholder',
};
const ANSWER_LIMIT = 40_000;
const INSTALLED = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe')];

export const listen = handler => new Promise(resolve => {
  const server = createServer(handler).listen(0, '127.0.0.1', () => resolve({server, origin: `http://127.0.0.1:${server.address().port}`}));
});

function hasMatchingBuild() {
  if (!existsSync(join(DIST, 'index.html')) || !existsSync(ASSETS)) return false;
  const remaining = new Set(BUILT_FOR);
  for (const name of readdirSync(ASSETS)) {
    if (!name.endsWith('.js')) continue;
    const text = readFileSync(join(ASSETS, name), 'utf8');
    for (const origin of remaining) if (text.includes(origin)) remaining.delete(origin);
    if (!remaining.size) return true;
  }
  return false;
}

export function ensureBuild({rebuild = false} = {}) {
  if (!rebuild && hasMatchingBuild()) return;
  if (REUSE_BUILD) throw new Error('Expected the budget-checked build with both synthetic origins.');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['run', 'build'], {
    cwd: WEB_ROOT,
    env: {...process.env, ...BUILD_ENV},
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm run build failed with exit code ${result.status}`);
}

export function servePages(apiOrigin) {
  if (!existsSync(join(DIST, 'index.html'))) throw new Error('Run npm run build first.');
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

export async function openChrome(path = process.env.CHROME_PATH) {
  const program = path || INSTALLED.find(existsSync);
  if (!program) throw new Error('Chrome was not found. Pass --chrome or set CHROME_PATH.');
  const profile = await mkdtemp(join(tmpdir(), 'cozy-chrome-'));
  // Avoids a failed Windows sign-in for each fresh test profile.
  if (process.platform === 'win32') await writeFile(join(profile, 'Local State'), '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"15000000000000000"}}');
  const chrome = spawn(program, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-features=BackForwardCache,SpareRendererForSitePerProcess', '--disable-gpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank']);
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
    const timer = setTimeout(() => waiting.get(id)?.reject(new Error(`${method} got no answer`)), ANSWER_LIMIT);
    const done = settle => value => {clearTimeout(timer); waiting.delete(id); settle(value);};
    waiting.set(id, {resolve: done(resolve), reject: done(reject)});
    socket.send(JSON.stringify({id: last, method, params, sessionId}));
  });
  return {
    send,
    // A new, empty browser profile. Tabs opened in the same one share storage, like someone's own tabs.
    profile: async () => (await send('Target.createBrowserContext')).browserContextId,
    // Without a profile to share, a tab gets its own, so signing out in one cannot affect another.
    async tab(onEvent, browserContextId) {
      const {targetId} = await send('Target.createTarget', {url: 'about:blank', newWindow: true, browserContextId: browserContextId || await this.profile()});
      const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
      listeners.set(sessionId, onEvent);
      return {targetId, send: (method, params) => send(method, params, sessionId)};
    },
    async close() {
      const closed = new Promise(resolve => {if (chrome.exitCode === null && chrome.signalCode === null) chrome.once('exit', resolve); else resolve();});
      await send('Browser.close').catch(() => chrome.kill());
      await closed;
      await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
    },
  };
}
