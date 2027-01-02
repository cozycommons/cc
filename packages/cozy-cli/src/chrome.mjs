import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CliError} from './result.mjs';

const CALL_MS = 25_000;
const START_MS = 20_000;

export const findChrome = (given, env = process.env) => given || env.CHROME_PATH || [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync);

export async function openChrome(path) {
  if (!path || !existsSync(path)) throw new CliError('INCONCLUSIVE', 'Chrome was not found.', {hint: 'Pass --chrome or set CHROME_PATH.'});
  const profile = await mkdtemp(join(tmpdir(), 'cozy-perf-chrome-'));
  const chrome = spawn(path, [
    // Arcade makes no load report in a browser that says it is automated, and the live run reads them (live.mjs).
    '--headless=new', '--disable-blink-features=AutomationControlled', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--mute-audio', '--disable-extensions', '--disable-background-networking',
    '--disable-component-update', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank',
  ], {stdio: ['ignore', 'ignore', 'pipe']});
  const exited = new Promise((resolve) => { chrome.once('exit', resolve); chrome.once('error', resolve); });
  const waiting = new Map();
  let socket;
  let last = 0;
  let listener = () => {};

  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket?.readyState !== WebSocket.OPEN) { reject(new Error('Chrome closed')); return; }
    const id = ++last;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out`)); }, CALL_MS);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      waiting.delete(id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({id, method, params, sessionId}));
  });
  const close = async () => {
    await send('Browser.close').catch(() => chrome.kill());
    const force = setTimeout(() => chrome.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(force);
    socket?.close();
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  };

  try {
    const address = await new Promise((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(new CliError('INCONCLUSIVE', 'Chrome did not start.')), START_MS);
      chrome.stderr.on('data', (data) => {
        log = (log + data).slice(-20_000);
        const found = /ws:\/\/\S+/.exec(log);
        if (found) { clearTimeout(timer); resolve(found[0]); }
      });
      void exited.then(() => { clearTimeout(timer); reject(new CliError('INCONCLUSIVE', 'Chrome closed as it started.')); });
    });
    socket = new WebSocket(address);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('Chrome closed')); });
    socket.onclose = () => { for (const done of Array.from(waiting.values())) done({error: {message: 'Chrome closed'}}); };
    socket.onmessage = ({data}) => {
      const message = JSON.parse(data);
      if (typeof message.id === 'number') {
        const done = waiting.get(message.id);
        if (typeof done === 'function') done(message);
      } else {
        listener(message);
      }
    };
    const {targetId} = await send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
    return {send, sessionId, close, page: (method, params) => send(method, params, sessionId), listen: (to) => { listener = to; }};
  } catch (error) {
    await close();
    throw error;
  }
}
