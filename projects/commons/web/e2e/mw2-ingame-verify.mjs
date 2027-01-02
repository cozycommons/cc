#!/usr/bin/env node
// Permanent real-WebGPU MW2 in-game verification suite (zero mocks, zero npm dependencies).
// Runs manually against a real WebGPU + Cozy Fridge environment (never in headless Linux CI):
//   node projects/commons/web/e2e/mw2-ingame-verify.mjs --url https://cozycommons.dev --out ./mw2-verify-out
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MW2_BOT_PERSONA_NAMES } from '../src/arcade/mw2Loadout.js';
import { analyzeFramePixels, analyzeSmearSequence } from './mw2-frame-health.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const ANSWER_LIMIT = 45_000;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
].filter(Boolean);

const FAKE_POINTER_LOCK_CANDIDATES = [
  join(homedir(), 'repos', 'arcade-games', 'sdk', 'bench', 'fake-pointer-lock.js'),
  join(homedir(), '.t3', 'scratch', 'test-browser-guard', 'fake-pointer-lock.js'),
  resolve(REPO_ROOT, '..', 'arcade-games', 'sdk', 'bench', 'fake-pointer-lock.js'),
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = {
    url: 'https://cozycommons.dev',
    loginUrl: '',
    out: resolve(process.cwd(), 'mw2-ingame-verify-out'),
    bots: 6,
    expectedWeapon: 'masada',
    seedLocalState: '',
    fakePointerLock: '',
    chrome: '',
    headed: false,
    expectBotWarfare: false,
    bootTimeoutSec: 75,
    spawnTimeoutSec: 15,
    minFps: 20,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--url') opts.url = next().replace(/\/+$/, '');
    else if (arg === '--login-url') opts.loginUrl = next();
    else if (arg === '--out') opts.out = resolve(next());
    else if (arg === '--bots') opts.bots = Math.max(0, Math.min(17, Number(next())));
    else if (arg === '--expected-weapon') opts.expectedWeapon = next().toLowerCase();
    else if (arg === '--seed-local-state') opts.seedLocalState = resolve(next());
    else if (arg === '--fake-pointer-lock') opts.fakePointerLock = resolve(next());
    else if (arg === '--chrome') opts.chrome = resolve(next());
    else if (arg === '--headed') opts.headed = true;
    else if (arg === '--expect-bot-warfare') opts.expectBotWarfare = true;
    else if (arg === '--boot-timeout-sec') opts.bootTimeoutSec = Math.max(10, Number(next()));
    else if (arg === '--spawn-timeout-sec') opts.spawnTimeoutSec = Math.max(3, Number(next()));
    else if (arg === '--min-fps') opts.minFps = Math.max(1, Number(next()));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function usage() {
  console.log(`Usage: node projects/commons/web/e2e/mw2-ingame-verify.mjs [options]

Options:
  --url <origin>                Base Cozy Commons origin (default: https://cozycommons.dev)
  --login-url <url>             Single-use tester login URL (else minted via scripts/cozy-tester.py)
  --out <dir>                   Output directory for screenshots & report.json
  --bots <N>                    Expected in-game AI bots count, 0 to 17 (default: 6)
  --expected-weapon <substr>    Expected active weapon substring after spawning (default: masada)
  --seed-local-state <path>     Optional Chrome Local State seed path
  --fake-pointer-lock <path>    Path to fake-pointer-lock.js
  --chrome <path>               Path to Chrome binary
  --headed                      Run visible browser window instead of --headless=new
  --boot-timeout-sec <N>        Boot timeout in seconds (default: 75)
  --spawn-timeout-sec <N>       Post-class-select spawn timeout in seconds (default: 15)
  --min-fps <N>                 Minimum average FPS gate (default: 20)
`);
}

function resolveFakePointerLock(explicit) {
  const candidates = explicit ? [explicit] : FAKE_POINTER_LOCK_CANDIDATES;
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) {
    throw new Error(
      `fake-pointer-lock.js not found. Checked: ${candidates.join(', ')}. Pass --fake-pointer-lock <path>.`,
    );
  }
  return found;
}

async function waitForTestBrowserGuard() {
  if (process.platform !== 'win32') return;
  const guardPath = join(homedir(), '.t3', 'scratch', 'test-browser-guard', 'status.json');
  if (!existsSync(guardPath)) return;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const status = JSON.parse(readFileSync(guardPath, 'utf8'));
      if (!status.hold) return;
      console.log(`[guard] waiting while test-browser-guard hold=true (${status.reason || 'active'})...`);
    } catch {
      return;
    }
    await sleep(2000);
  }
  throw new Error('Aborted: test-browser-guard remained in hold=true for >120s.');
}

async function seedChromeProfile(profileDir, explicitSeed) {
  const defaultSeed = join(homedir(), '.t3', 'scratch', 'chrome-seed', 'Local State');
  const seedPath = explicitSeed || (existsSync(defaultSeed) ? defaultSeed : '');
  const dest = join(profileDir, 'Local State');
  if (seedPath && existsSync(seedPath)) {
    await copyFile(seedPath, dest);
    return seedPath;
  }
  if (process.platform === 'win32') {
    await writeFile(
      dest,
      '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"1500000000000000"}}',
    );
    return 'synthetic-win32-local-state';
  }
  return 'none';
}

function mintTesterLoginUrl(baseUrl) {
  const scriptPath = join(REPO_ROOT, 'scripts', 'cozy-tester.py');
  if (!existsSync(scriptPath)) {
    throw new Error(`Missing ${scriptPath}; pass --login-url <url> explicitly.`);
  }
  const pyBins = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  const args = [
    scriptPath,
    '--pool',
    '--account',
    'Crispy Mango',
    '--target',
    'commons',
    '--mode',
    'link',
    '--next',
    '/arcade/mw2',
  ];
  let lastError = '';
  for (const bin of pyBins) {
    const res = spawnSync(bin, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, PYTHONUTF8: '1' },
    });
    if (res.error) {
      lastError = res.error.message;
      continue;
    }
    if (res.status === 0) {
      const link = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => /^https?:\/\//.test(s));
      if (link) {
        if (baseUrl && baseUrl !== 'https://cozycommons.dev') {
          const parsed = new URL(link);
          const custom = new URL(baseUrl);
          parsed.protocol = custom.protocol;
          parsed.host = custom.host;
          return parsed.toString();
        }
        return link;
      }
      lastError = `No URL printed by cozy-tester.py: ${res.stdout}`;
    } else {
      lastError = (res.stderr || res.stdout || `exit ${res.status}`).trim();
    }
  }
  throw new Error(`Failed to mint tester login link via scripts/cozy-tester.py: ${lastError}`);
}

async function launchWebGpuChrome({ chromePath, headed, seedLocalState }) {
  const program = chromePath || CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!program) throw new Error('Chrome binary not found. Pass --chrome or set CHROME_PATH.');

  await waitForTestBrowserGuard();
  const profileDir = await mkdtemp(join(tmpdir(), 'cozy-mw2-verify-'));
  const seededFrom = await seedChromeProfile(profileDir, seedLocalState);

  const flags = [
    ...(headed ? [] : ['--headless=new']),
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--window-size=1280,720',
    '--no-first-run',
    '--mute-audio',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []),
    'about:blank',
  ];

  const chrome = spawn(program, flags, { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolveUrl, rejectUrl) => {
    let stderr = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Chrome DevTools did not start in time.\n${stderr}`)), 25_000);
    chrome.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = /ws:\/\/\S+/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[0]);
      }
    });
    chrome.once('error', (err) => {
      clearTimeout(timer);
      rejectUrl(err);
    });
    chrome.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Chrome exited early (${code}).\n${stderr}`));
    });
  });

  const socket = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    socket.onopen = res;
    socket.onerror = rej;
  });

  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();

  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (!msg.id) {
      const fn = listeners.get(msg.sessionId);
      if (typeof fn === 'function') fn(msg);
      return;
    }
    const call = pending.get(msg.id);
    if (!call) return;
    if (msg.error) call.reject(new Error(`${call.method}: ${msg.error.message}`));
    else call.resolve(msg.result);
  };

  socket.onclose = () => {
    for (const { reject } of pending.values()) reject(new Error('Chrome DevTools socket closed'));
    pending.clear();
  };

  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    if (socket.readyState !== WebSocket.OPEN) {
      rej(new Error('Chrome DevTools socket is closed'));
      return;
    }
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`${method} timed out after ${ANSWER_LIMIT}ms`));
    }, ANSWER_LIMIT);
    pending.set(id, {
      method,
      resolve: (v) => { clearTimeout(timer); pending.delete(id); res(v); },
      reject: (e) => { clearTimeout(timer); pending.delete(id); rej(e); },
    });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });

  return {
    seededFrom,
    profileDir,
    async newTab(onEvent) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      listeners.set(sessionId, onEvent);
      return {
        targetId,
        sessionId,
        send: (method, params = {}) => send(method, params, sessionId),
      };
    },
    async close() {
      const exited = new Promise((res) => {
        if (chrome.exitCode !== null || chrome.signalCode !== null) res();
        else chrome.once('exit', res);
      });
      await send('Browser.close').catch(() => chrome.kill());
      try { socket.close(); } catch { /* ignore */ }
      await Promise.race([exited, sleep(5000)]);
      if (chrome.exitCode === null && chrome.signalCode === null) {
        try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
      }
      await rm(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    },
  };
}

async function evalJs(tab, expression, { awaitPromise = true } = {}) {
  const res = await tab.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (res.exceptionDetails) {
    const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate exception';
    throw new Error(text);
  }
  return res.result?.value;
}

async function assertFakePointerLock(tab, stage) {
  const ok = await evalJs(tab, 'window.__fakePointerLock === true', { awaitPromise: false });
  if (ok !== true) {
    throw new Error(`ABORT (${stage}): window.__fakePointerLock !== true; refusing to send browser input.`);
  }
}

async function capturePng(tab, outPath) {
  const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(data, 'base64');
  if (outPath) await writeFile(outPath, buf);
  return buf;
}

async function tapKey(tab, code, key, vk, holdMs = 130, afterMs = 350) {
  await assertFakePointerLock(tab, `tapKey:${code}`);
  await tab.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    code,
    key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  });
  await sleep(holdMs);
  await tab.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    code,
    key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  });
  await sleep(afterMs);
}

async function pollUntil(fn, timeoutMs, intervalMs = 400, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

const READ_ENGINE_STATE_EXPR = `(() => {
  const M = window.Module;
  const readDvar = (name) => {
    if (!M || !M._rex_bo1_cmd_char || !M._rex_bo1_dvar_query || !M._rex_bo1_dvar_char) return null;
    for (let i = 0; i < name.length; i += 1) M._rex_bo1_cmd_char(name.charCodeAt(i));
    const len = M._rex_bo1_dvar_query();
    let out = '';
    for (let j = 0; j < len; j += 1) out += String.fromCharCode(M._rex_bo1_dvar_char(j));
    return out === '?' ? null : out;
  };
  const readStr = (len) => {
    if (!M || !M._rex_mw2_str_char || len <= 0) return '';
    let out = '';
    for (let i = 0; i < len; i += 1) out += String.fromCharCode(M._rex_mw2_str_char(i));
    return out;
  };
  const perf = window.__cozyPerf ? window.__cozyPerf.snapshot() : null;
  const pmType = M && M._rex_mw2_player_state ? M._rex_mw2_player_state(0) : null;
  const health = M && M._rex_mw2_player_health ? M._rex_mw2_player_health(0) : null;
  const activeBots = M && M._rex_mw2_active_bots ? M._rex_mw2_active_bots() : null;
  const aliveBots = M && M._rex_mw2_alive_bots ? M._rex_mw2_alive_bots() : null;
  const weapon = M && M._rex_mw2_player_weapon_query ? readStr(M._rex_mw2_player_weapon_query(0)) : '';
  const botNames = [];
  if (M && M._rex_mw2_bot_name_query && M._rex_mw2_str_char) {
    for (let slot = 1; slot < 18; slot += 1) {
      const len = M._rex_mw2_bot_name_query(slot);
      if (len > 0) botNames.push({ slot, name: readStr(len) });
    }
  }
  return {
    href: window.location.href,
    fakePointerLock: window.__fakePointerLock === true,
    hasModule: Boolean(M),
    sv_running: readDvar('sv_running'),
    cl_ingame: readDvar('cl_ingame'),
    ui_mapname: readDvar('ui_mapname'),
    party_minplayers: readDvar('party_minplayers'),
    scr_game_playerwaittime: readDvar('scr_game_playerwaittime'),
    scr_game_matchstarttime: readDvar('scr_game_matchstarttime'),
    bots_main: readDvar('bots_main'),
    bots_skill: readDvar('bots_skill'),
    bots_manage_add: readDvar('bots_manage_add'),
    bots_main_kickBotsAtEnd: readDvar('bots_main_kickBotsAtEnd'),
    pmType,
    health,
    activeBots,
    aliveBots,
    botNames,
    weapon,
    perf,
  };
})()`;

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }

  await mkdir(opts.out, { recursive: true });
  const fakePointerLockPath = resolveFakePointerLock(opts.fakePointerLock);
  const fakePointerLockSrc = await readFile(fakePointerLockPath, 'utf8');
  const loginUrl = opts.loginUrl || mintTesterLoginUrl(opts.url);

  const report = {
    startedAt: new Date().toISOString(),
    url: opts.url,
    botsRequested: opts.bots,
    expectedWeapon: opts.expectedWeapon,
    outDir: opts.out,
    gates: {
      bootAndFastStart: { pass: false },
      frameHealthAndNoSmear: { pass: false },
      botPersonaNames: { pass: false },
      unlockAllAndLoadout: { pass: false },
      runtimeStability: { pass: false },
    },
    pageErrors: [],
    screenshots: {},
  };

  let browser = null;
  try {
    browser = await launchWebGpuChrome({
      chromePath: opts.chrome,
      headed: opts.headed,
      seedLocalState: opts.seedLocalState,
    });
    report.chromeProfileSeed = browser.seededFrom;

    const tab = await browser.newTab((evt) => {
      if (evt.method === 'Runtime.exceptionThrown') {
        const d = evt.params?.exceptionDetails;
        const text = d?.exception?.description || d?.text || 'Uncaught exception';
        report.pageErrors.push({ source: 'Runtime.exceptionThrown', text });
      }
    });

    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await tab.send('Page.addScriptToEvaluateOnNewDocument', {
      source: fakePointerLockSrc,
      runImmediately: true,
    });

    console.log('[verify] Navigating to tester login URL...');
    await tab.send('Page.navigate', { url: loginUrl });

    // Wait for /arcade/mw2 lobby & Ready to play.
    await pollUntil(async () => {
      const state = await evalJs(tab, `(() => {
        const path = window.location.pathname;
        const startBtn = [...document.querySelectorAll('button')].find((b) => /Start Match/i.test(b.textContent || ''));
        return path.startsWith('/arcade/mw2') && startBtn && !startBtn.disabled
          ? { path, text: startBtn.textContent.trim() }
          : null;
      })()`, { awaitPromise: false });
      return state;
    }, 60_000, 500, 'MW2 Lobby Start Match enabled');

    await assertFakePointerLock(tab, 'lobby');

    // Configure Create a Class -> Class 1 (Assault: ACR + Red Dot Sight) and requested bot count.
    await evalJs(tab, `(() => {
      const clickBtn = (re, root = document) => {
        const btn = [...root.querySelectorAll('button, [role="tab"], [role="radio"]')].find((el) => re.test((el.textContent || '').trim()));
        if (btn) btn.click();
        return Boolean(btn);
      };
      clickBtn(/^Create a Class$/i);
      return true;
    })()`, { awaitPromise: false });
    await sleep(300);

    await evalJs(tab, `(() => {
      const panel = document.querySelector('[aria-label="Create a Class"]');
      if (!panel) return false;
      const clickIn = (selector, re) => {
        const root = selector ? panel.querySelector(selector) : panel;
        if (!root) return false;
        const btn = [...root.querySelectorAll('button')].find((b) => re.test((b.textContent || '').trim()));
        if (btn && btn.getAttribute('aria-pressed') !== 'true') btn.click();
        return Boolean(btn);
      };
      clickIn('[aria-label="Custom class slots"]', /Class 1/i);
      clickIn('[aria-label="Primary Weapon"]', /\\bACR\\b/i);
      clickIn('[aria-label="Attachment"]', /Red Dot Sight/i);
      return true;
    })()`, { awaitPromise: false });
    await sleep(250);

    // Ensure requested bots count in Match Rules.
    await evalJs(tab, `((wantedBots) => {
      const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => /^Match Rules$/i.test((el.textContent || '').trim()));
      if (tab) tab.click();
      return wantedBots;
    })(${opts.bots})`, { awaitPromise: false });
    await sleep(300);
    const pickedBots = await evalJs(tab, `((wantedBots) => {
      const group = document.querySelector('[aria-label="AI Bots"]');
      if (!group) return false;
      const label = wantedBots === 0 ? 'None' : String(wantedBots);
      const radio = [...group.querySelectorAll('[role="radio"]')].find((el) => (el.textContent || '').trim() === label);
      if (radio) radio.click();
      return Boolean(radio);
    })(${opts.bots})`, { awaitPromise: false });
    if (!pickedBots) throw new Error(`AI Bots preset ${opts.bots} not found in Match Rules.`);
    await sleep(250);

    await evalJs(tab, `(() => {
      const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => /^Lobby$/i.test((el.textContent || '').trim()));
      if (tab) tab.click();
      return true;
    })()`, { awaitPromise: false });
    await sleep(300);

    const lobbyShot = join(opts.out, '01-lobby.png');
    await capturePng(tab, lobbyShot);
    report.screenshots.lobby = lobbyShot;

    // Launch match from Lobby.
    await assertFakePointerLock(tab, 'before-start-match');
    console.log('[verify] Clicking Start Match...');
    const clicked = await evalJs(tab, `(() => {
      const nav = document.querySelector('[aria-label="Modern Warfare 2 navigation"]') || document;
      const btn = [...nav.querySelectorAll('button')].find((b) => /Start Match/i.test(b.textContent || '') && !b.disabled);
      if (!btn) return false;
      btn.click();
      return true;
    })()`, { awaitPromise: false });
    if (!clicked) throw new Error('Could not click Start Match button in MW2 Lobby.');

    // Wait for navigation to /arcade/mw2/web/ shell.
    await pollUntil(async () => {
      const href = await evalJs(tab, 'window.location.href', { awaitPromise: false });
      return href && href.includes('/arcade/mw2/web') ? href : null;
    }, 30_000, 300, 'navigation to /arcade/mw2/web/');

    await assertFakePointerLock(tab, 'webgpu-shell-loaded');

    // Gate 1a: Boot to cl_ingame === '1' && sv_running === '1' within bootTimeoutSec.
    const bootStartedAt = Date.now();
    console.log(`[verify] Waiting up to ${opts.bootTimeoutSec}s for cl_ingame=1 & sv_running=1...`);
    const ingameState = await pollUntil(async () => {
      const st = await evalJs(tab, READ_ENGINE_STATE_EXPR, { awaitPromise: false });
      if (st && st.cl_ingame === '1' && st.sv_running === '1') return st;
      return null;
    }, opts.bootTimeoutSec * 1000, 500, 'cl_ingame === "1" && sv_running === "1"');
    const bootElapsedSec = Number(((Date.now() - bootStartedAt) / 1000).toFixed(2));

    const teamShot = join(opts.out, '02-team-select.png');
    await capturePng(tab, teamShot);
    report.screenshots.teamSelect = teamShot;

    // Select Team (Auto-Assign) -> Choose Custom Class 1 ("Assault").
    // In MW2 TU6 CHOOSE CLASS, items 0..4 are stock Default Classes (Grenadier..Riot Control) and 5..9 are the five
    // Lobby classes, so 5x ArrowDown lands on Custom Class 1. ArrowUp would wrap to Custom Class 5.
    console.log('[verify] Selecting Team & Custom Class 1 (Assault)...');
    await sleep(600);
    await tapKey(tab, 'Space', ' ', 32, 140, 1200);
    for (let i = 0; i < 5; i += 1) await tapKey(tab, 'ArrowDown', 'ArrowDown', 40, 120, 250);
    const classShot = join(opts.out, '03-class-select.png');
    await capturePng(tab, classShot);
    report.screenshots.classSelect = classShot;

    await tapKey(tab, 'Space', ' ', 32, 140, 350);
    const classSelectedAt = Date.now();

    // Capture consecutive pre-match frames while waiting for player to spawn alive (pm_type === 0 && health > 0).
    const preMatchBuffers = [];
    let spawnedState = null;
    const spawnDeadline = classSelectedAt + opts.spawnTimeoutSec * 1000;
    while (Date.now() < spawnDeadline) {
      const st = await evalJs(tab, READ_ENGINE_STATE_EXPR, { awaitPromise: false });
      if (st && st.pmType === 0 && typeof st.health === 'number' && st.health > 0) {
        spawnedState = st;
        break;
      }
      if (preMatchBuffers.length < 4) {
        const shotPath = join(opts.out, `04-prematch-${preMatchBuffers.length + 1}.png`);
        const buf = await capturePng(tab, shotPath);
        preMatchBuffers.push(buf);
        report.screenshots[`prematch_${preMatchBuffers.length}`] = shotPath;
      }
      await sleep(500);
    }

    const spawnElapsedSec = Number(((Date.now() - classSelectedAt) / 1000).toFixed(2));
    const fastStartDvarsOk = ingameState.party_minplayers === '1' && ingameState.scr_game_playerwaittime === '0';
    const spawnedAlive = Boolean(spawnedState && spawnedState.pmType === 0 && spawnedState.health > 0);
    const bootPass = bootElapsedSec <= opts.bootTimeoutSec
      && fastStartDvarsOk
      && spawnedAlive
      && spawnElapsedSec <= opts.spawnTimeoutSec;

    report.gates.bootAndFastStart = {
      pass: bootPass,
      bootElapsedSec,
      spawnElapsedSec,
      cl_ingame: ingameState.cl_ingame,
      sv_running: ingameState.sv_running,
      party_minplayers: ingameState.party_minplayers,
      scr_game_playerwaittime: ingameState.scr_game_playerwaittime,
      scr_game_matchstarttime: ingameState.scr_game_matchstarttime,
      pmType: spawnedState?.pmType ?? null,
      health: spawnedState?.health ?? null,
    };

    // Gate 2: Gameplay frame health & zero pre-match/gameplay smear.
    // On a fresh profile (cold OPFS shader cache), async WebGPU shader compile can take ~8-12s after spawn
    // before the 3D scene paints over the cleared frame. Poll up to 20s for the first healthy 3D frame so
    // cold profiles don't false-fail while permanently black/broken 3D still hard-fails.
    const shaderWarmDeadline = Date.now() + 20_000;
    while (Date.now() < shaderWarmDeadline) {
      const probePng = await tab.send('Page.captureScreenshot', { format: 'png' });
      const probeStats = analyzeFramePixels(Buffer.from(probePng.data, 'base64'));
      if (probeStats.isGameplayHealthy) break;
      await sleep(1200);
    }

    const gameplayBuffers = [];
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) {
        await tapKey(tab, 'KeyD', 'd', 68, 180, 250);
        await tab.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: 640 + i * 45,
          y: 360,
        });
        await sleep(300);
      }
      const shotPath = join(opts.out, `05-gameplay-${i + 1}.png`);
      const buf = await capturePng(tab, shotPath);
      gameplayBuffers.push(buf);
      report.screenshots[`gameplay_${i + 1}`] = shotPath;
    }

    const gameplayFrameStats = gameplayBuffers.map(analyzeFramePixels);
    const gameplaySmear = analyzeSmearSequence(gameplayBuffers, { minSkyLuma: 35 });
    // Pre-match on a cold profile may still be compiling 3D shaders (clean black backdrop), so check for HUD trail
    // accumulation (`trailSmear`) here while `gameplaySmear` + `isGameplayHealthy` strictly enforce full-color 3D sky.
    const preMatchSmear = preMatchBuffers.length > 0
      ? analyzeSmearSequence(preMatchBuffers, { minSkyLuma: 0 })
      : { smeared: false, reason: 'skipped_instant_spawn', skyMinLuma: null, frames: [], transitions: [] };

    const allGameplayHealthy = gameplayFrameStats.length > 0 && gameplayFrameStats.every((s) => s.isGameplayHealthy);
    const framePass = allGameplayHealthy && !gameplaySmear.smeared && !preMatchSmear.smeared;
    report.gates.frameHealthAndNoSmear = {
      pass: framePass,
      gameplayFrames: gameplayFrameStats,
      gameplaySmear,
      preMatchSmear,
    };

    // Gate 3: Real In-Game Bot Persona Names (wait up to 18s: Bot Warfare staggers bot spawns by 0.25s).
    let botState = await evalJs(tab, READ_ENGINE_STATE_EXPR, { awaitPromise: false });
    if (opts.bots > 0 && ((botState.activeBots || 0) < opts.bots || (botState.aliveBots || 0) < opts.bots)) {
      botState = await pollUntil(async () => {
        const st = await evalJs(tab, READ_ENGINE_STATE_EXPR, { awaitPromise: false });
        if ((st.activeBots || 0) >= opts.bots && (st.aliveBots || 0) >= opts.bots && st.botNames.length >= opts.bots) {
          return st;
        }
        return null;
      }, 18_000, 500, `${opts.bots} active & alive bots`).catch(async () => (
        evalJs(tab, READ_ENGINE_STATE_EXPR, { awaitPromise: false })
      ));
    }

    const personaSet = new Set(MW2_BOT_PERSONA_NAMES);
    const rawBotNames = (botState.botNames || []).map((b) => b.name);
    const genericBotNames = rawBotNames.filter((n) => /^bot\d+$/i.test(n));
    const unknownBotNames = rawBotNames.filter((n) => !personaSet.has(n));
    // Prove Bot Warfare GSC itself executed: `_bot.gsc` creates `bots_main_kickBotsAtEnd` and consumes `bots_manage_add` -> '0'.
    const botWarfareExecuted = botState.bots_main === '1'
      && botState.bots_main_kickBotsAtEnd !== null
      && (opts.bots === 0 || botState.bots_manage_add === '0');
    const botsPass = (botState.activeBots ?? 0) >= opts.bots
      && (botState.aliveBots ?? 0) >= opts.bots
      && genericBotNames.length === 0
      && unknownBotNames.length === 0
      && (opts.bots === 0 || rawBotNames.length >= opts.bots)
      && (!opts.expectBotWarfare || botWarfareExecuted);

    report.gates.botPersonaNames = {
      pass: botsPass,
      botWarfareActive: botWarfareExecuted,
      expectBotWarfare: opts.expectBotWarfare,
      botsSkill: botState.bots_skill,
      botsManageAdd: botState.bots_manage_add,
      botsKickAtEnd: botState.bots_main_kickBotsAtEnd,
      expectedBots: opts.bots,
      activeBots: botState.activeBots,
      aliveBots: botState.aliveBots,
      botNames: rawBotNames,
      genericBotNames,
      unknownBotNames,
    };

    // Gate 4: Real In-Game Unlock-All & Lobby ACR Loadout.
    const activeWeapon = String(botState.weapon || '');
    const weaponPass = activeWeapon.toLowerCase().includes(opts.expectedWeapon);
    report.gates.unlockAllAndLoadout = {
      pass: weaponPass,
      expectedSubstring: opts.expectedWeapon,
      actualWeapon: activeWeapon,
    };

    // Gate 5: Runtime Stability (0 uncaught JS/WASM page errors, FPS >= minFps).
    await sleep(1500);
    const finalState = await evalJs(tab, READ_ENGINE_STATE_EXPR, { awaitPromise: false });
    const avgFps = Number((finalState.perf?.avgFps || 0).toFixed(2));
    const perfErrors = Array.isArray(finalState.perf?.errors) ? finalState.perf.errors : [];
    const totalErrors = report.pageErrors.length + perfErrors.length;
    const stabilityPass = totalErrors === 0 && avgFps >= opts.minFps;

    report.gates.runtimeStability = {
      pass: stabilityPass,
      avgFps,
      minFps: opts.minFps,
      frames: finalState.perf?.frames ?? 0,
      uncaughtExceptions: report.pageErrors.length,
      perfErrors,
    };

    // Gate 6: Low-Latency Pacing & Raw Mouse Swipe Responsiveness.
    const mouseProbe = await evalJs(tab, `(async () => {
      const m = window.Module;
      const readDvar = (name) => {
        if (!m || !m._rex_bo1_cmd_char || !m._rex_bo1_dvar_query || !m._rex_bo1_dvar_char) return null;
        for (let i = 0; i < name.length; i += 1) m._rex_bo1_cmd_char(name.charCodeAt(i));
        const len = m._rex_bo1_dvar_query();
        let out = '';
        for (let j = 0; j < len; j += 1) out += String.fromCharCode(m._rex_bo1_dvar_char(j));
        return out === '?' ? null : out;
      };
      const stat = (i) => (m && m._rex_bo1_mouse_stat ? m._rex_bo1_mouse_stat(i) : -1);
      const rVsync = readDvar('r_vsync');
      const mFilter = readDvar('m_filter');
      const samples = [];
      if (m && m._rex_input_on_raw_mouse_move && m._rex_bo1_mouse_stat) {
        for (let k = 0; k < 3; k += 1) {
          const y0 = stat(2);
          const t0 = performance.now();
          m._rex_input_on_raw_mouse_move(120, 0);
          let dtMs = -1;
          let dYaw = 0;
          while (performance.now() - t0 < 200) {
            const y1 = stat(2);
            const delta = ((y1 - y0 + 540) % 360) - 180;
            if (Math.abs(delta) > 0.5) {
              dtMs = Number((performance.now() - t0).toFixed(1));
              dYaw = Number(delta.toFixed(2));
              break;
            }
            await new Promise((r) => setTimeout(r, 2));
          }
          samples.push({ dtMs, dYaw });
          await new Promise((r) => setTimeout(r, 60));
        }
      }
      return {
        rVsync,
        mFilter,
        aimSuppressed: stat(6),
        samples,
      };
    })()`, { awaitPromise: true });

    const validSamples = (mouseProbe.samples || []).filter((s) => s.dtMs >= 0 && Math.abs(s.dYaw) > 0.5);
    const sortedMs = validSamples.map((s) => s.dtMs).sort((a, b) => a - b);
    const medianMouseMs = sortedMs.length ? sortedMs[Math.floor(sortedMs.length / 2)] : null;
    const mousePass = mouseProbe.rVsync === '0'
      && mouseProbe.mFilter === '0'
      && validSamples.length === 3
      && medianMouseMs !== null
      && medianMouseMs <= 60;

    report.gates.mouseAndLowLatency = {
      pass: mousePass,
      rVsync: mouseProbe.rVsync,
      mFilter: mouseProbe.mFilter,
      aimSuppressed: mouseProbe.aimSuppressed,
      medianMouseMs,
      samples: mouseProbe.samples,
    };
  } finally {
    if (browser) {
      await browser.close().catch((err) => {
        console.error('[verify] Chrome cleanup warning:', err.message);
      });
    }
  }

  report.finishedAt = new Date().toISOString();
  const allPassed = Object.values(report.gates).every((g) => g.pass === true);
  report.allPassed = allPassed;

  const reportPath = join(opts.out, 'report.json');
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');

  console.log('\n=== MW2 Real-WebGPU In-Game Verification Summary ===');
  for (const [name, gate] of Object.entries(report.gates)) {
    console.log(`  [${gate.pass ? 'PASS' : 'FAIL'}] ${name}`);
  }
  console.log(`Report written to: ${reportPath}`);

  if (!allPassed) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('[verify] FATAL:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
