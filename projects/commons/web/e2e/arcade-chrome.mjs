// Shared headless Chrome and local static server helpers for arcade e2e scripts.
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {extname, join, normalize} from 'node:path';
import {fileURLToPath} from 'node:url';

export const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
export const BUILT_FOR = ['http://127.0.0.1:8000', 'http://127.0.0.1:54321'];
const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2'};

export function findChrome(override) {
  const path = override || process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe')].find(existsSync);
  if (!path) throw new Error('Chrome was not found. Pass --chrome or set CHROME_PATH.');
  return path;
}

export const listen = handler => new Promise(resolve => {
  const server = createServer(handler).listen(0, '127.0.0.1', () => resolve({server, origin: `http://127.0.0.1:${server.address().port}`}));
});

export function pages(apiOrigin) {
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

export async function openChrome(chromePath, {prefix = 'arcade-e2e-', timeoutMs = 40_000} = {}) {
  const profile = await mkdtemp(join(tmpdir(), prefix));
  // Avoids a failed Windows sign-in for each fresh test profile.
  if (process.platform === 'win32') await writeFile(join(profile, 'Local State'), '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"15000000000000000"}}');
  const chrome = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-features=BackForwardCache,SpareRendererForSitePerProcess', '--disable-gpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank']);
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
    if (!message.id) {listeners.get(message.sessionId)?.(message); return;}
    const call = waiting.get(message.id);
    if (message.error) call?.reject(new Error(message.error.message));
    else call?.resolve(message.result);
  };
  socket.onclose = () => {for (const {reject} of waiting.values()) reject(new Error('Chrome closed'));};
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {reject(new Error('Chrome closed')); return;}
    const id = ++last;
    const timer = setTimeout(() => waiting.get(id)?.reject(new Error(`${method} got no answer`)), timeoutMs);
    const done = settle => value => {clearTimeout(timer); waiting.delete(id); settle(value);};
    waiting.set(id, {resolve: done(resolve), reject: done(reject)});
    socket.send(JSON.stringify({id, method, params, sessionId}));
  });
  return {
    async tab(onEvent) {
      const {browserContextId} = await send('Target.createBrowserContext');
      const {targetId} = await send('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
      listeners.set(sessionId, onEvent);
      const tabSend = (method, params) => send(method, params, sessionId);
      tabSend.close = async () => {listeners.delete(sessionId); await send('Target.disposeBrowserContext', {browserContextId}).catch(() => {});};
      return tabSend;
    },
    async close() {
      const closed = new Promise(resolve => {if (chrome.exitCode === null && chrome.signalCode === null) chrome.once('exit', resolve); else resolve();});
      await send('Browser.close').catch(() => chrome.kill());
      socket.close();
      await closed;
      await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
    },
  };
}
