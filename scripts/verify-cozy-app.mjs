#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Console } from 'node:console';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs as parseNodeArgs } from 'node:util';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const loopback = '127.0.0.1';
function resolveRole(role) {
  switch (role) {
    case 'member': return 'member';
    case 'contributor': return 'contributor';
    case 'owner': return 'owner';
    case 'public': return 'public';
    default: throw new Error('Unknown Cozy App role');
  }
}

function syntheticUserId(role) {
  switch (resolveRole(role)) {
    case 'member': return '11111111-1111-4111-8111-111111111111';
    case 'contributor': return '22222222-2222-4222-8222-222222222222';
    case 'owner': return '33333333-3333-4333-8333-333333333333';
    case 'public': return null;
  }
}
const coreTools = ['snapshot', 'query', 'act'];
const redirectBlocked = 'x-cozy-verification-redirect-blocked';
const requestTimeout = 30_000;
const appSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const readPragma = /^PRAGMA\s+(?:table_info|index_list|table_list)(?:\s*\(\s*(?:\w+|'(?:[^']|'')*'|"(?:[^"]|"")*")\s*\))?$/i;

function viewportSize(width, height) {
  if (![width, height].every((size) => Number.isSafeInteger(size) && size > 0)) {
    throw new Error('Viewport must have positive integer dimensions (WxH)');
  }
  return { width, height };
}

export function parseArgs(args) {
  const { values, positionals } = parseNodeArgs({
    args,
    allowPositionals: true,
    options: {
      state: { type: 'string', default: 'empty' },
      role: { type: 'string' },
      viewport: { type: 'string', default: '390x844' },
      browser: { type: 'string', default: 'chromium' },
      out: { type: 'string' },
      interactive: { type: 'boolean', default: false },
      'skip-build': { type: 'boolean', default: false },
    },
  });
  const [slug] = positionals;
  if (positionals.length !== 1 || !appSlug.test(slug)) {
    throw new Error('Expected one Cozy App slug');
  }
  if (!['empty', 'seeded'].includes(values.state)) throw new Error('State must be empty or seeded');
  if (values.role !== undefined) resolveRole(values.role);
  if (!['chromium', 'webkit'].includes(values.browser)) throw new Error('Browser must be chromium or webkit');
  if (values.out === '') throw new Error('Output directory must not be empty');
  if (!/^\d+x\d+$/.test(values.viewport)) throw new Error('Viewport must use WxH');
  return {
    slug,
    state: values.state,
    role: values.role,
    viewport: viewportSize(...values.viewport.split('x').map(Number)),
    browser: values.browser,
    out: values.out,
    interactive: values.interactive,
    skipBuild: values['skip-build'],
  };
}

export async function loadAppManifest(slug, root = repoRoot) {
  const manifest = JSON.parse(await readFile(path.join(root, 'infra/apps/edge/apps.json'), 'utf8'));
  let app = manifest.apps.find((entry) => entry.slug === slug);
  if (!app && appSlug.test(slug)) {
    const project = path.join(root, 'projects', slug);
    const file = path.join(project, 'package.json');
    const source = await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const pkg = source && JSON.parse(source);
    if (pkg?.name === slug && pkg.dependencies?.['@cozy/app'] === 'file:../../packages/cozy-app') {
      app = { slug, project_dir: 'projects/' + slug, visibility: 'private' };
    }
  }
  if (!app) throw new Error(`Unknown Cozy App "${slug}"`);
  if (!['public', 'private'].includes(app.visibility) || typeof app.project_dir !== 'string') {
    throw new Error(`Invalid manifest entry for "${slug}"`);
  }
  const projectsDir = await realpath(path.join(root, 'projects'));
  const projectDir = await realpath(path.resolve(root, app.project_dir));
  if (!projectDir.startsWith(projectsDir + path.sep)) {
    throw new Error(`Project directory for "${slug}" must be under projects/`);
  }
  const visibility = app.visibility === 'public' ? 'public' : 'private';
  return {
    slug: String(app.slug),
    visibility,
    projectDir,
    defaultRole: visibility === 'public' ? 'public' : 'member',
  };
}

function relativeURL(relativePath, origin) {
  if (typeof relativePath !== 'string' || !relativePath.startsWith('/') ||
      relativePath.startsWith('//') || relativePath.includes('\\') ||
      [...relativePath].some((char) => char <= ' ' || char === String.fromCharCode(127))) {
    throw new Error('Expected a relative path starting with one slash');
  }
  const url = new URL(relativePath, origin);
  if (url.origin !== origin) throw new Error('Expected a same-origin path');
  return url;
}

function hopHeaders(headers) {
  return new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
    'te', 'trailer', 'transfer-encoding', 'upgrade',
    ...(headers.connection ?? '').split(',').map((header) => header.trim().toLowerCase()),
  ]);
}

function deny(response, status, message, headers) {
  response.writeHead(status, headers).end(message);
}

function upstreamError(response, error) {
  if (response.headersSent) response.destroy(error);
  else if (!response.destroyed) deny(response, 502, 'Local Worker unavailable');
}

function externalRedirect(location, base) {
  try {
    const target = new URL(location, base);
    return target.origin !== base.origin || Boolean(target.username || target.password);
  } catch {
    return true;
  }
}

export function createIdentityAdapter({ targetPort, role, userId, visibility }) {
  const safeRole = resolveRole(role);
  const isPrivate = visibility === 'private';
  const localHost = () => `${loopback}:${server.address().port}`;
  function hasLocalHost(request) {
    return request.headers.host === localHost() && request.headersDistinct.host?.length === 1;
  }
  const server = createServer((incoming, outgoing) => {
    if (!hasLocalHost(incoming)) return deny(outgoing, 400, 'Invalid Host');
    const host = localHost();
    const origin = `http://${host}`;
    if (incoming.headers.upgrade !== undefined) return deny(outgoing, 426, 'Upgrade unsupported');

    let url;
    let pathname;
    try {
      url = relativeURL(incoming.url, origin);
      pathname = new URL(origin + decodeURIComponent(url.pathname).replaceAll('\\', '/')).pathname;
    } catch {
      return deny(outgoing, 400, 'Invalid path');
    }
    if (/^\/+_(admin|commons)(?:\/|$)/.test(pathname)) return deny(outgoing, 404, 'Not Found');
    if (isPrivate && safeRole === 'public') return deny(outgoing, 403, 'Forbidden');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(incoming.method) &&
        incoming.headers.origin !== undefined && incoming.headers.origin !== origin) {
      return deny(outgoing, 403, 'Invalid Origin');
    }

    const excluded = hopHeaders(incoming.headers);
    const headers = Object.create(null);
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (!excluded.has(name) && !['authorization', 'cookie', 'forwarded'].includes(name) &&
          !name.startsWith('x-forwarded-') && !name.startsWith('x-commons-')) {
        headers[name] = value;
      }
    }
    headers.host = host;
    headers['x-commons-app-role'] = safeRole;
    if (safeRole !== 'public' && userId) headers['x-commons-app-user'] = userId;

    const upstream = httpRequest({
      hostname: loopback, port: targetPort, path: url.pathname + url.search,
      method: incoming.method, headers, signal: AbortSignal.timeout(requestTimeout),
    }, (response) => {
      // Playwright routes only the first URL in a redirect chain.
      if (response.statusCode >= 300 && response.statusCode < 400 &&
          response.headers.location !== undefined && externalRedirect(response.headers.location, url)) {
        response.destroy();
        deny(outgoing, 502, 'External redirect blocked', { [redirectBlocked]: '1' });
        return;
      }
      const excludedResponse = hopHeaders(response.headers);
      excludedResponse.add(redirectBlocked);
      const responseHeaders = Object.fromEntries(
        Object.entries(response.headers).filter(([name]) => !excludedResponse.has(name)),
      );
      outgoing.writeHead(response.statusCode, responseHeaders);
      response.on('error', (error) => upstreamError(outgoing, error));
      response.pipe(outgoing);
    });
    outgoing.on('close', () => upstream.destroy());
    upstream.on('error', (error) => upstreamError(outgoing, error));
    incoming.on('error', (error) => upstream.destroy(error));
    incoming.pipe(upstream);
  });
  server.on('upgrade', (request, socket) => {
    const status = hasLocalHost(request) ? '426 Upgrade Required' : '400 Bad Request';
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroySoon();
  });
  return server;
}

export function buildInitScript() {
  function installWebMcp() {
    const tools = new Map();
    window.__cozyWebMcpTools = tools;
    Object.defineProperty(document, 'modelContext', {
      value: {
        async registerTool(tool) { tools.set(tool.name, tool); },
        async unregisterTool(name) { tools.delete(name); },
      },
    });
  }
  return `(${installWebMcp.toString()})()`;
}

async function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

function localEnvironment(tmpDir) {
  const allowed = ['PATH', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'SYSTEMROOT'];
  return {
    ...Object.fromEntries(allowed.filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    HOME: tmpDir,
    TMPDIR: tmpDir,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_HIDE_BANNER: 'true',
    npm_config_update_notifier: 'false',
  };
}

export function withoutDotEnv() {
  const code = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const readFileSync = fs.readFileSync;
    fs.readFileSync = function (file, options) {
      const filePath = file instanceof URL ? file.pathname : String(file);
      if (/(?:^|\\/)(?:\\.env|\\.dev\\.vars)(?:\\.[^/]*)?$/.test(filePath)) {
        return (typeof options === 'string' || options?.encoding) ? '' : Buffer.alloc(0);
      }
      return readFileSync.call(this, file, options);
    };
    syncBuiltinESMExports();
  `;
  // Vite reads its dotenv files even with an empty inherited environment.
  return `--import=data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}

function startChild(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 2, 2] });
  const ended = new Promise((resolve) => {
    child.once('error', (error) => resolve(error));
    child.once('exit', (code, signal) => resolve(code === 0 ? null : new Error(
      `${path.basename(command)} exited with ${signal ?? code}`,
    )));
  });
  return { child, ended };
}

function signalGroup(pid, signal) {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

async function stopChild({ child, ended }) {
  if (!signalGroup(child.pid, 'SIGTERM')) return;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && signalGroup(child.pid, 0)) await delay(50);
  if (signalGroup(child.pid, 'SIGKILL')) {
    await Promise.race([ended, delay(250, undefined, { ref: false })]);
  }
}

function abortable(operation, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(operation).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function waitForWorker(port, worker, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  async function poll() {
    while (!deadline.aborted) {
      for (const route of ['/health', '/']) {
        const response = await fetch(`http://${loopback}:${port}${route}`, {
          redirect: 'manual', signal: AbortSignal.any([deadline, AbortSignal.timeout(5000)]),
        }).catch(() => null);
        if (!response) break;
        await response.body?.cancel();
        if (response.status === 200) return;
      }
      await delay(100, undefined, { signal: deadline });
    }
  }
  try {
    await abortable(Promise.race([
      poll(),
      worker.ended.then((error) => { throw error ?? new Error('Wrangler stopped during startup'); }),
    ]), deadline);
  } catch (error) {
    if (deadline.aborted && !signal.aborted) throw new Error('Local Worker did not start within 30 seconds');
    throw error;
  }
}

async function resolveBrowser(projectDir, browserName = 'chromium') {
  const locations = [projectDir, repoRoot, path.join(repoRoot, 'projects/workout')];
  for (const location of new Set(locations)) {
    const require = createRequire(path.join(location, 'package.json'));
    for (const name of ['playwright', '@playwright/test']) {
      let entry;
      try {
        entry = require.resolve(name);
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        continue;
      }
      return require(entry)[browserName];
    }
  }
  throw new Error('Playwright is missing. Install the project dependencies or the Workout dev dependencies.');
}

function inspectOverlays() {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const issues = [];
  const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')];
  let visibleCount = 0;
  for (const dialog of dialogs) {
    const rect = dialog.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = getComputedStyle(dialog);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    visibleCount += 1;
    const labelledBy = dialog.getAttribute('aria-labelledby');
    const label = dialog.getAttribute('aria-label') ||
      (labelledBy ? document.getElementById(labelledBy)?.textContent?.trim() : '') ||
      dialog.getAttribute('role');
    if (rect.left < -1 || rect.top < -1 || rect.right > viewportWidth + 1 || rect.bottom > viewportHeight + 1) {
      issues.push({
        kind: 'overlay-viewport-overflow',
        label,
        bounds: {
          x: Math.round(rect.x), y: Math.round(rect.y),
          width: Math.round(rect.width), height: Math.round(rect.height),
        },
        viewport: { width: viewportWidth, height: viewportHeight },
      });
    }
    for (const button of dialog.querySelectorAll('button')) {
      const btnRect = button.getBoundingClientRect();
      if (btnRect.width <= 0 || btnRect.height <= 88) continue;
      const lines = (button.innerText || '').split('\n').map(line => line.trim()).filter(Boolean);
      const range = document.createRange();
      range.selectNodeContents(button);
      const textHeight = range.getBoundingClientRect().height;
      if (lines.length <= 2 && textHeight > 0 && textHeight < btnRect.height * 0.45) {
        issues.push({
          kind: 'stretched-overlay-button',
          label,
          button: (button.textContent || button.getAttribute('aria-label') || '').trim().slice(0, 80),
          buttonHeight: Math.round(btnRect.height),
          textHeight: Math.round(textHeight),
        });
      }
    }
  }
  return { count: visibleCount, hasIssues: issues.length > 0, issues };
}

function inspectOverflow() {
  const width = window.innerWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  const overflowing = scrollWidth > width;
  function selector(element) {
    if (element.id) return '#' + CSS.escape(element.id);
    const tag = element.localName;
    if (!element.parentElement) return tag;
    const siblings = [...element.parentElement.children].filter((child) => child.localName === tag);
    return selector(element.parentElement) + ' > ' + tag + ':nth-of-type(' + (siblings.indexOf(element) + 1) + ')';
  }
  const offenders = overflowing ? [...document.querySelectorAll('*')].flatMap((element) => {
    const { x, y, width: elementWidth, height, left, right } = element.getBoundingClientRect();
    const excess = Math.max(right - width, -left);
    return elementWidth > 0 && excess > 1
      ? [{ element, excess, bounds: { x, y, width: elementWidth, height } }] : [];
  }).sort((a, b) => b.excess - a.excess).slice(0, 10).map(({ element, bounds }) => ({
    selector: selector(element), bounds,
  })) : [];
  return { overflowing, viewportWidth: width, scrollWidth, offenders };
}

function plainObject(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export async function validatePreparation(projectDir, options = {}) {
  if (!plainObject(options)) throw new Error('prepare() must return a plain object');
  const { wranglerConfig, wranglerVars = {}, expectedHttpStatuses = [] } = options;
  const wranglerArgs = [];
  if (wranglerConfig !== undefined) {
    if (typeof wranglerConfig !== 'string' || wranglerConfig.includes('..') ||
        !/^[\w.-]+(?:\/[\w.-]+)*$/.test(wranglerConfig)) {
      throw new Error('Expected a safe relative Wrangler config filename');
    }
    const root = await realpath(projectDir);
    const config = await realpath(path.resolve(root, wranglerConfig));
    if (!config.startsWith(root + path.sep) || !(await stat(config)).isFile()) {
      throw new Error('Wrangler config must be a file inside the project directory');
    }
    wranglerArgs.push('--config', config);
  }
  if (!plainObject(wranglerVars)) throw new Error('Expected Wrangler vars as a plain object');
  for (const [key, value] of Object.entries(wranglerVars)) {
    if (!/^[A-Z0-9_]+$/.test(key) || typeof value !== 'string' || !/^[A-Za-z0-9._-]+$/.test(value)) {
      throw new Error('Expected a safe Wrangler variable name and value');
    }
    wranglerArgs.push('--var', `${key}:${value}`);
  }
  if (!Array.isArray(expectedHttpStatuses)) throw new Error('Expected HTTP statuses as an array');
  const expectations = expectedHttpStatuses.map((entry) => {
    if (!plainObject(entry)) throw new Error('Expected an HTTP status descriptor');
    const { method, path: pathname, status, count = 1 } = entry;
    const origin = 'http://127.0.0.1';
    const url = relativeURL(pathname, origin);
    if (typeof method !== 'string' || !/^[A-Z]+$/.test(method) ||
        !Number.isInteger(status) || status < 400 || status > 599 ||
        !Number.isSafeInteger(count) || count < 1 || pathname.includes('#')) {
      throw new Error('Expected an HTTP error status with an uppercase method, relative path without a fragment, and positive integer count');
    }
    return { method, path: url.pathname + url.search, status, count };
  });
  return { wranglerArgs, expectedHttpStatuses: expectations };
}

export function classifyHttpErrors(origin, expectations, responses, consoleErrors) {
  const remaining = expectations.map(entry => entry.count ?? 1);
  const consoleCounts = new Map();
  const consoleKey = (url, status) => JSON.stringify([url, status]);
  const httpErrors = responses.map(response => {
    const url = new URL(response.url);
    const index = url.origin === origin ? expectations.findIndex((entry, i) =>
      remaining[i] > 0 && url.pathname + url.search === entry.path &&
      response.method === entry.method && response.status === entry.status) : -1;
    const expected = index !== -1;
    if (expected) {
      remaining[index] -= 1;
      const key = consoleKey(response.url, response.status);
      consoleCounts.set(key, (consoleCounts.get(key) ?? 0) + 1);
    }
    return { ...response, expected };
  });
  const classifiedConsoleErrors = consoleErrors.map(error => {
    const status = Number(error.message.match(
      /^Failed to load resource: the server responded with a status of (\d{3})(?: \([^\r\n]*\))?$/,
    )?.[1]);
    const key = consoleKey(error.url, status);
    const count = consoleCounts.get(key) ?? 0;
    const expected = error.source === 'network' && count > 0;
    if (expected) consoleCounts.set(key, count - 1);
    return { ...error, expected };
  });
  const missingHttpStatuses = expectations.filter((_, i) => remaining[i] > 0);
  return { httpErrors, consoleErrors: classifiedConsoleErrors, missingHttpStatuses };
}

export function diagnosticsPassed(diagnostics) {
  return !diagnostics.consoleErrors.some(error => !error.expected) && !diagnostics.pageErrors.length &&
    !diagnostics.unexpectedDialogs.length && !diagnostics.httpErrors.some(error => !error.expected) &&
    !diagnostics.missingHttpStatuses.length && !diagnostics.overlays?.hasIssues &&
    !(diagnostics.overlayIssues?.length);
}

export async function createDriver(browser, origin, viewport, expectedHttpStatuses = [], browserName = 'chromium') {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', timezoneId: 'UTC' });
  context.setDefaultTimeout(10_000);
  context.setDefaultNavigationTimeout(requestTimeout);
  const blockedRequests = new WeakSet();
  const events = {
    consoleErrors: [], pageErrors: [], requestFailures: [], httpErrors: [], unexpectedDialogs: [], overlayIssues: [],
  };
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    blockedRequests.add(request);
    if (url.origin === 'https://fonts.googleapis.com' && request.resourceType() === 'stylesheet') {
      return route.fulfill({ status: 204, contentType: 'text/css' });
    }
    events.requestFailures.push({ url: request.url(), method: request.method(), error: 'Off-origin request blocked' });
    return route.abort('blockedbyclient');
  });
  await context.routeWebSocket('**/*', (socket) => {
    events.requestFailures.push({ url: socket.url(), method: 'GET', error: 'WebSocket unsupported' });
    return socket.close();
  });
  await context.addInitScript({ content: buildInitScript() });
  const page = await context.newPage();
  context.on('requestfailed', (request) => {
    if (!blockedRequests.has(request)) {
      events.requestFailures.push({
        url: request.url(), method: request.method(), error: request.failure()?.errorText,
      });
    }
  });
  context.on('response', (response) => {
    if (response.status() >= 400 && new URL(response.url()).origin === origin) {
      events.httpErrors.push({ url: response.url(), method: response.request().method(), status: response.status() });
    }
  });
  if (browserName === 'chromium') {
    const session = await context.newCDPSession(page);
    session.on('Log.entryAdded', ({ entry }) => {
      if (entry.level === 'error') {
        events.consoleErrors.push({ message: entry.text, url: entry.url, source: entry.source });
      }
    });
    await session.send('Log.enable');
  }
  page.on('console', (message) => {
    if (!['error', 'assert'].includes(message.type())) return;
    if (message.args().length || !message.text()) {
      events.consoleErrors.push({ message: message.text(), url: message.location().url, source: 'console' });
    }
  });
  page.on('pageerror', (error) => events.pageErrors.push(error.message));
  let expectedDialog;
  page.on('dialog', (dialog) => {
    if (expectedDialog) return;
    events.unexpectedDialogs.push({ message: dialog.message(), type: dialog.type() });
    void dialog.dismiss().catch(() => undefined);
  });

  let tools = [];
  function execute(name, args) {
    return abortable(page.evaluate(({ name, args }) => {
      const tool = window.__cozyWebMcpTools?.get(name);
      if (!tool) throw new Error(`WebMCP tool "${name}" is not registered`);
      return tool.execute(args);
    }, { name, args }), AbortSignal.timeout(requestTimeout));
  }

  const webmcp = {
    async tools() {
      tools = await page.evaluate(() => [...(window.__cozyWebMcpTools?.keys() ?? [])].sort());
      return tools;
    },
    get available() { return coreTools.every((tool) => tools.includes(tool)); },
    async waitForTools(timeoutMs = 5000) {
      const handle = await page.waitForFunction(
        (names) => names.every((name) => window.__cozyWebMcpTools?.has(name)), coreTools, { timeout: timeoutMs },
      ).catch((error) => {
        if (error.name !== 'TimeoutError') throw error;
      });
      await handle?.dispose();
      await webmcp.tools();
      return webmcp.available;
    },
    snapshot: () => execute('snapshot', {}),
    query: (args = {}) => execute('query', args),
    async act(steps, { confirm } = {}) {
      if (confirm === undefined) return execute('act', { steps });
      if (expectedDialog) throw new Error('Another WebMCP confirmation is pending');
      const { accept = false, expectMessage } = confirm;
      if (typeof accept !== 'boolean') throw new Error('Confirmation accept must be a boolean');
      let handling;
      const handle = (dialog) => {
        expectedDialog = undefined;
        handling = (async () => {
          const type = dialog.type();
          const message = dialog.message();
          const matches = type === 'confirm' && (expectMessage === undefined || message === expectMessage);
          const accepted = matches && accept;
          await (accepted ? dialog.accept() : dialog.dismiss());
          return { seen: true, type, message, accepted };
        })();
        void handling.catch(() => undefined);
      };
      expectedDialog = handle;
      page.once('dialog', handle);
      try {
        const result = await execute('act', { steps });
        const dialog = await handling;
        assert.ok(dialog, 'Expected a WebMCP confirmation dialog');
        assert.equal(dialog.type, 'confirm', `Expected confirm dialog, got ${dialog.type}`);
        if (expectMessage !== undefined) assert.equal(dialog.message, expectMessage);
        return { ...result, dialog };
      } finally {
        page.removeListener('dialog', handle);
        expectedDialog = undefined;
      }
    },
  };

  async function navigate(operation) {
    tools = [];
    const response = await operation();
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch((error) => {
      if (error.name !== 'TimeoutError') throw error;
    });
    await webmcp.tools();
    return response;
  }

  return {
    page, webmcp,
    setViewport: (width, height) => page.setViewportSize(viewportSize(width, height)),
    goto(relativePath) {
      const url = relativeURL(relativePath, origin);
      return navigate(() => page.goto(url.href, { waitUntil: 'load' }));
    },
    reload: () => navigate(() => page.reload({ waitUntil: 'load' })),
    async diagnostics({ captureName } = {}) {
      const overflow = await page.evaluate(inspectOverflow);
      const overlays = await page.evaluate(inspectOverlays);
      if (captureName && overlays.hasIssues) {
        for (const issue of overlays.issues) {
          events.overlayIssues.push({ capture: captureName, ...issue });
        }
      }
      return {
        ...structuredClone(events), overflow, overlays,
        ...classifyHttpErrors(origin, expectedHttpStatuses, events.httpErrors, events.consoleErrors),
      };
    },
  };
}

export function createRequester(origin, signal) {
  return async (relativePath, { method = 'GET', body, headers } = {}) => {
    const url = relativeURL(relativePath, origin);
    const requestHeaders = new Headers(headers);
    if (Array.isArray(body) || (body && Object.getPrototypeOf(body) === Object.prototype)) {
      body = JSON.stringify(body);
      if (!requestHeaders.has('content-type')) requestHeaders.set('content-type', 'application/json');
    }
    const response = await fetch(url, {
      method, body, headers: requestHeaders, redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]),
    });
    if (response.headers.has(redirectBlocked)) {
      await response.body?.cancel();
      throw new Error('External redirect blocked');
    }
    return response;
  };
}

async function findSqliteDatabases(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sqlite') && entry.name !== 'metadata.sqlite')
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

async function readSqlite(dbPath, query, params) {
  let statement = query.trim().replace(/;$/, '').trimEnd();
  if (!statement || /[;\0]/.test(statement)) throw new Error('Provide one SQL statement');
  if (/^WITH\b/i.test(statement)) {
    statement = `SELECT * FROM (\n${statement}\n)`;
  } else if (!/^(?:SELECT|EXPLAIN\s+(?:QUERY\s+PLAN\s+)?(?:SELECT|WITH|INSERT|UPDATE|DELETE))\b/i.test(statement) &&
      !readPragma.test(statement)) {
    throw new Error('Provide a read-only SQL statement');
  }

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(statement).all(...params);
    const slicedRows = rows.slice(0, 500).map((row) => Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key, value instanceof Uint8Array ? { base64: Buffer.from(value).toString('base64') } : value,
      ]),
    ));
    return { rows: slicedRows, row_count: slicedRows.length, truncated: rows.length > 500 };
  } finally {
    db.close();
  }
}

export function createSqlClient({ slug, workerPort, role, userId, persistDir, signal }) {
  if (typeof slug !== 'string' || !appSlug.test(slug)) throw new Error('Expected one Cozy App slug');
  if (!Number.isInteger(workerPort) || workerPort < 1 || workerPort > 65535) {
    throw new Error('Expected a valid local Worker port');
  }
  const safeRole = resolveRole(role);
  const safeUserId = userId ?? syntheticUserId(safeRole);
  const endpoint = `http://${loopback}:${workerPort}/api/${slug}/sql`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Commons-App-Caller': 'mcp',
    'X-Commons-App-Role': safeRole,
  };
  if (safeRole !== 'public' && safeUserId) headers['X-Commons-App-User'] = safeUserId;
  const databaseRoot = path.join(persistDir, 'v3', 'do');
  let directSqlAvailable = false;

  function post(sql, params, mode) {
    const timeout = AbortSignal.timeout(requestTimeout);
    return fetch(endpoint, {
      method: 'POST', headers, body: JSON.stringify({ sql, params, mode }), redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  return {
    async probe() {
      const response = await post('SELECT 1 AS ok', [], 'read');
      await response.body?.cancel();
      directSqlAvailable = response.status === 200;
    },
    async sql(query, { params = [], mode = 'read', database } = {}) {
      if (typeof query !== 'string' || !query.trim()) throw new Error('Expected a non-empty SQL query');
      if (!Array.isArray(params)) throw new Error('SQL params must be an array');
      if (mode !== 'read' && mode !== 'write') throw new Error('SQL mode must be read or write');
      signal?.throwIfAborted();
      if (directSqlAvailable) {
        const response = await post(query, params, mode);
        if (!response.ok) {
          const snippet = (await response.text()).slice(0, 500);
          throw new Error(`Direct SQL returned HTTP ${response.status}: ${snippet}`);
        }
        return { ...await response.json(), via: 'direct-sql' };
      }

      if (mode === 'write') {
        throw new Error(`Direct SQL writes are unavailable for "${slug}" (no /api/${slug}/sql endpoint); mutate state through domain APIs or seed().`);
      }
      if (database !== undefined && typeof database !== 'string') throw new Error('SQL database must be a string');
      const databases = await findSqliteDatabases(databaseRoot);
      const matches = database === undefined ? databases : databases.filter((entry) => entry.includes(database));
      if (matches.length === 0) {
        throw new Error(`No local Durable Object SQLite database found yet for "${slug}"`);
      }
      if (matches.length > 1) {
        throw new Error(`Multiple local Durable Object SQLite databases match for "${slug}". Pass database to select one: ${matches.join(', ')}`);
      }
      const [relativePath] = matches;
      signal?.throwIfAborted();
      const result = await readSqlite(path.join(databaseRoot, relativePath), query, params);
      return { via: 'sqlite-readonly', mode: 'read', database: relativePath, ...result };
    },
    async getMode() {
      if (directSqlAvailable) return 'direct-sql';
      return (await findSqliteDatabases(databaseRoot)).length ? 'sqlite-readonly' : 'none';
    },
  };
}

function createCapture(driver, evidenceDir, captures) {
  return async (name, { viewport, fullPage = false, note } = {}) => {
    const safeName = name.replace(/[^\w.-]+/g, '-').replace(/^\.+/, '').slice(0, 120);
    if (!safeName) throw new Error('Capture name must contain a filename');
    if (viewport) await driver.setViewport(viewport.width, viewport.height);
    const imagePath = path.join(evidenceDir, safeName + '.png');
    const metaPath = path.join(evidenceDir, safeName + '.json');
    const tools = await driver.webmcp.tools();
    const snapshot = tools.includes('snapshot') ? await driver.webmcp.snapshot() : null;
    await driver.page.screenshot({ path: imagePath, fullPage });
    const { overflow, overlays, ...events } = await driver.diagnostics({ captureName: name });
    const diagnostics = Object.fromEntries(Object.entries(events).map(([key, entries]) => [key, entries.length]));
    await writeFile(metaPath, JSON.stringify({
      timestamp: new Date().toISOString(), url: driver.page.url(), viewport: driver.page.viewportSize(),
      note: note ?? null, overflow, overlays, webmcp: { tools, snapshot }, diagnostics,
    }, null, 2) + '\n');
    const capture = { name, imagePath, metaPath, overflow, overlays, webmcpCount: tools.length };
    captures.push(capture);
    return capture;
  };
}

async function findVerifier(projectDir) {
  const file = path.join(projectDir, 'scripts/verify.mjs');
  if (!await access(file).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })) return null;
  return import(pathToFileURL(file).href);
}

function print(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

async function interactive({ driver, sql, capture, ready, signal: stopSignal }) {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const idle = new AbortController();
  const signal = AbortSignal.any([idle.signal, stopSignal]);
  const timer = setTimeout(() => idle.abort(new Error('Interactive idle timeout')), 10 * 60_000);
  reader.on('line', () => timer.refresh());
  async function serve() {
    print(ready);
    for await (const line of reader) {
      if (signal.aborted) break;
      let id = null;
      try {
        const command = JSON.parse(line);
        id = command.id ?? null;
        const { args, steps, confirm, path: relativePath, width, height, name, viewport, fullPage, note } = command;
        let result;
        switch (command.command) {
          case 'snapshot': result = await driver.webmcp.snapshot(); break;
          case 'query': result = await driver.webmcp.query(args); break;
          case 'act': result = await driver.webmcp.act(steps, { confirm }); break;
          case 'goto':
            await driver.goto(relativePath);
            result = { url: driver.page.url() };
            break;
          case 'reload':
            await driver.reload();
            result = { url: driver.page.url() };
            break;
          case 'viewport':
            await driver.setViewport(width, height);
            result = driver.page.viewportSize();
            break;
          case 'capture': result = await capture(name, { viewport, fullPage, note }); break;
          case 'diagnostics': result = await driver.diagnostics(); break;
          case 'sql':
            result = await sql(command.sql, {
              params: command.params ?? [], mode: command.mode ?? 'read', database: command.database,
            });
            break;
          case 'close': print({ id, ok: true, result: null }); return;
          default: throw new Error('Unknown interactive command');
        }
        if (!signal.aborted) print({ id, ok: true, result: result ?? null });
      } catch (error) {
        if (!signal.aborted) print({ id, ok: false, error: error.message });
      }
    }
  }
  try {
    signal.throwIfAborted();
    await abortable(serve(), signal);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    reader.close();
    process.stdin.pause();
  }
}

async function makeEvidenceDir(out, slug, now) {
  if (out) {
    const directory = path.resolve(out);
    await mkdir(directory, { recursive: true });
    return directory;
  }
  for (let time = now.getTime(); ; time += 1000) {
    const stamp = new Date(time).toISOString().replace(/[-:]|\.\d{3}/g, '');
    const directory = path.join(repoRoot, '.cozy-verification', stamp, slug);
    await mkdir(path.dirname(directory), { recursive: true });
    try {
      await mkdir(directory);
      return directory;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function main(args, signal) {
  const {
    slug, state, role: overrideRole, viewport, browser: browserName, out, interactive: isInteractive, skipBuild,
  } = parseArgs(args);
  const app = await loadAppManifest(slug);
  const { projectDir, visibility } = app;
  const role = resolveRole(overrideRole ?? app.defaultRole);
  const userId = syntheticUserId(role);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const evidenceDir = await makeEvidenceDir(out, slug, now);
  const captures = [];
  const base = { slug, state, role, browser: browserName, evidenceDir };
  const tmpDir = await mkdtemp('/tmp/cozy-v-');
  const persistDir = path.join(tmpDir, 'state');
  let build;
  let worker;
  let sqlClient;
  let proxy;
  let browser;
  let driver;
  async function run() {
    try {
      signal.throwIfAborted();
      const verifyModule = await abortable(findVerifier(projectDir), signal);
      if (state === 'seeded' && typeof verifyModule?.seed !== 'function') {
        throw new Error(`Seeded verification requires ${slug}/scripts/verify.mjs to export seed()`);
      }

      const prepareOptions = await abortable(Promise.resolve(verifyModule?.prepare?.({ state, role })), signal);
      const preparation = await abortable(validatePreparation(projectDir, prepareOptions), signal);
      const env = localEnvironment(tmpDir);
      if (!skipBuild) {
        build = startChild('npm', ['run', 'build:frontend'], projectDir, { ...env, NODE_OPTIONS: withoutDotEnv() });
        const failure = await abortable(build.ended, signal);
        if (failure) throw failure;
      }

      const wrangler = path.join(projectDir, 'node_modules/.bin/wrangler');
      await access(wrangler, constants.X_OK);
      const workerPort = await freePort();
      const envFile = path.join(tmpDir, 'empty.env');
      await writeFile(envFile, '');
      signal.throwIfAborted();
      worker = startChild(wrangler, [
        'dev', '--ip', loopback, '--port', String(workerPort), '--inspector-port', '0',
        '--persist-to', persistDir, '--local', '--env-file', envFile,
        '--show-interactive-dev-session=false', ...preparation.wranglerArgs,
      ], projectDir, env);
      await waitForWorker(workerPort, worker, signal);
      sqlClient = createSqlClient({ slug, workerPort, role, userId, persistDir, signal });
      await sqlClient.probe();
      const { sql } = sqlClient;
      proxy = createIdentityAdapter({ targetPort: workerPort, role, userId, visibility });
      const proxyPort = await listen(proxy);
      const origin = `http://${loopback}:${proxyPort}`;
      const request = createRequester(origin, signal);
      if (state === 'seeded') await abortable(verifyModule.seed({ request, sql, today, userId, role }), signal);

      const browserType = await resolveBrowser(projectDir, browserName);
      const executablePath = browserName === 'chromium'
        ? (process.env.CHROME_EXECUTABLE ||
          await access('/usr/bin/google-chrome', constants.X_OK).then(() => '/usr/bin/google-chrome', () => undefined))
        : undefined;
      signal.throwIfAborted();
      browser = await browserType.launch({
        ...(executablePath ? { executablePath } : {}),
        env: { ...process.env, TMPDIR: tmpDir, XDG_CONFIG_HOME: tmpDir },
        timeout: requestTimeout,
        handleSIGINT: false,
        handleSIGTERM: false,
      });
      driver = await abortable(createDriver(browser, origin, viewport, preparation.expectedHttpStatuses, browserName), signal);
      const capture = createCapture(driver, evidenceDir, captures);
      await abortable(driver.goto('/'), signal);
      await abortable(driver.webmcp.waitForTools(), signal);
      if (isInteractive) {
        const tools = await driver.webmcp.tools();
        const sqlMode = await sqlClient.getMode();
        await interactive({
          driver, sql, capture, signal,
          ready: { ready: true, ...base, url: origin, webmcpRegistered: driver.webmcp.available, tools, sqlMode },
        });
        return null;
      }

      let verifyResult = null;
      if (typeof verifyModule?.verify === 'function') {
        verifyResult = await abortable(verifyModule.verify({ driver, request, sql, capture, today, userId, role, state }), signal) ?? null;
      } else {
        await abortable(capture('initial'), signal);
        await abortable(capture('desktop', { viewport: { width: 1440, height: 900 } }), signal);
      }
      const webmcpTools = await driver.webmcp.tools();
      const diagnostics = await driver.diagnostics();
      const ok = diagnosticsPassed(diagnostics) && verifyResult !== false && verifyResult?.ok !== false;
      const sqlMode = await sqlClient.getMode();
      return { ok, ...base, sqlMode, webmcpRegistered: driver.webmcp.available, webmcpTools, captures, diagnostics, verifyResult };
    } catch (error) {
      const canInspect = driver && !signal.aborted;
      const inspect = AbortSignal.timeout(2000);
      const webmcpTools = canInspect ? await abortable(driver.webmcp.tools(), inspect).catch(() => []) : [];
      const diagnostics = canInspect ? await abortable(driver.diagnostics(), inspect).catch(() => null) : null;
      const sqlMode = await sqlClient?.getMode().catch(() => 'none') ?? 'none';
      return {
        ok: false, ...base, sqlMode, webmcpRegistered: driver?.webmcp.available ?? false, webmcpTools,
        captures, diagnostics, verifyResult: null, error: error.message,
      };
    }
  }

  let summary;
  let cleanup;
  try {
    summary = await run();
  } finally {
    cleanup = await Promise.allSettled([
      browser?.close(), proxy && closeServer(proxy), worker && stopChild(worker), build && stopChild(build),
    ]);
    await rm(tmpDir, { recursive: true, force: true });
  }
  for (const result of cleanup) {
    if (result.status === 'rejected') throw result.reason;
  }
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  globalThis.console = new Console(process.stderr);
  const stop = new AbortController();
  const onInterrupt = () => {
    if (!stop.signal.aborted) stop.abort(new Error('Interrupted by SIGINT'));
  };
  const onTerminate = () => {
    if (!stop.signal.aborted) stop.abort(new Error('Interrupted by SIGTERM'));
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    const summary = await main(process.argv.slice(2), stop.signal);
    if (summary) print(summary);
    process.exitCode = stop.signal.aborted ? 1 : Number(summary?.ok === false);
  } catch (error) {
    print({ ok: false, error: error.message });
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
  }
}
