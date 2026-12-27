#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const DEFAULT_SUPABASE_URL = 'https://dhjnrnhjghsulbevfhno.supabase.co';
export const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_Td812RXXwRalE3wzkN17Ow_MDiEZuwG';
export const DEFAULT_API_URL = 'https://api.cozycommons.dev';
export const DEFAULT_APPS_DOMAIN = 'cozycommons.dev';

const APP_SLUG_RE = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$/;
const RESERVED_TARGET_SLUGS = new Set([
  'account', 'admin', 'api', 'apps', 'arcade', 'assets', 'auth', 'cdn', 'chat', 'dice',
  'docs', 'fridge', 'help', 'login', 'logout', 'mail', 'static', 'status', 'support', 'trips', 'www',
]);

export function resolveTesterTarget(rawUrl, appsDomain = DEFAULT_APPS_DOMAIN) {
  let host;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const domain = appsDomain.trim().toLowerCase().replace(/^\.+/, '');
  if (!domain) return null;
  if (host === domain || host === `www.${domain}`) return 'commons';
  const suffix = `.${domain}`;
  if (!host.endsWith(suffix)) return null;
  const slug = host.slice(0, -suffix.length);
  if (!APP_SLUG_RE.test(slug) || RESERVED_TARGET_SLUGS.has(slug)) return null;
  return slug;
}

export function resolveAuthConfig(env = process.env) {
  const testerKey = (env.COZYCOMMONS_TESTER_KEY || env.COZY_TESTER_KEY || '').trim();
  if (testerKey) {
    if (!testerKey.startsWith('cct_')) {
      throw new Error('COZYCOMMONS_TESTER_KEY must be a valid cct_ test account key');
    }
    return {
      mode: 'tester-key',
      testerKey,
      apiUrl: (env.COZY_API_URL || DEFAULT_API_URL).trim().replace(/\/$/, ''),
      appsDomain: (env.APPS_DOMAIN || DEFAULT_APPS_DOMAIN).trim().toLowerCase(),
    };
  }
  const email = env.COZYCOMMONS_TEST_EMAIL || env.TEST_EMAIL;
  const password = env.COZYCOMMONS_TEST_PASSWORD || env.TEST_PASSWORD;
  if (email && password) {
    return {
      mode: 'password',
      supabaseUrl: env.COZYCOMMONS_SUPABASE_URL || env.SUPABASE_URL || DEFAULT_SUPABASE_URL,
      anonKey: env.COZYCOMMONS_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY,
      email,
      password,
    };
  }
  throw new Error('Auth mode requires COZYCOMMONS_TESTER_KEY (or legacy COZYCOMMONS_TEST_EMAIL and COZYCOMMONS_TEST_PASSWORD)');
}

export async function exchangeTesterKey({
  apiUrl = DEFAULT_API_URL,
  testerKey,
  target,
  mode = 'link',
  nextPath = null,
  fetchImpl = fetch,
}) {
  if (!testerKey || !testerKey.startsWith('cct_')) {
    throw new Error('Invalid test account key');
  }
  const base = apiUrl.replace(/\/$/, '');
  const payload = { target, mode, ...(nextPath ? { next: nextPath } : {}) };
  const res = await fetchImpl(`${base}/account/test-accounts/exchange`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${testerKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const detail = typeof body?.detail === 'string' ? body.detail : '';
    throw new Error(`Test account exchange failed (${res.status}${detail ? `: ${detail}` : ''})`);
  }
  return res.json();
}

export function shaMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = actual.trim().toLowerCase();
  const e = expected.trim().toLowerCase();
  if (!a || !e || a === 'unknown') return false;
  return a === e || a.startsWith(e) || e.startsWith(a);
}

export function supabaseStorageKey(supabaseUrl) {
  const host = new URL(supabaseUrl).hostname;
  const ref = host.split('.')[0];
  if (!ref) throw new Error(`Could not derive Supabase project ref from ${supabaseUrl}`);
  return `sb-${ref}-auth-token`;
}

export function parseArgs(argv) {
  const opts = {
    urls: [],
    shaUrls: [],
    expectSha: null,
    waitMs: 120_000,
    pollMs: 3_000,
    timeoutMs: 15_000,
    auth: false,
    requireWebMcp: false,
    httpOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--url') opts.urls.push(next());
    else if (arg === '--sha-url') opts.shaUrls.push(next());
    else if (arg === '--expect-sha') opts.expectSha = next();
    else if (arg === '--wait-ms') opts.waitMs = Number(next());
    else if (arg === '--poll-ms') opts.pollMs = Number(next());
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(next());
    else if (arg === '--auth') opts.auth = true;
    else if (arg === '--require-webmcp') opts.requireWebMcp = true;
    else if (arg === '--http-only') opts.httpOnly = true;
    else if (arg.startsWith('http://') || arg.startsWith('https://')) opts.urls.push(arg);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

export function buildWebMcpInitScript(sessionInjection = null) {
  return `(() => {
    const tools = new Map();
    window.__liveWebMcpTools = tools;
    const context = {
      async registerTool(def) {
        if (def && typeof def.name === 'string') tools.set(def.name, def);
        return { unregister() { if (def?.name) tools.delete(def.name); } };
      },
      unregisterTool(name) { tools.delete(name); },
      provideContext(opts) {
        tools.clear();
        for (const def of opts?.tools ?? []) {
          if (def && typeof def.name === 'string') tools.set(def.name, def);
        }
      },
      clearContext() { tools.clear(); },
    };
    if (!('modelContext' in document)) {
      Object.defineProperty(document, 'modelContext', { value: context, configurable: true });
    }
    if (typeof navigator !== 'undefined' && !('modelContext' in navigator)) {
      Object.defineProperty(navigator, 'modelContext', { value: context, configurable: true });
    }
    const injection = ${JSON.stringify(sessionInjection)};
    if (injection && injection.key && injection.session) {
      try {
        window.localStorage.setItem(injection.key, JSON.stringify(injection.session));
      } catch {}
    }
  })();`;
}

export async function waitForSha(url, expectedSha, { waitMs = 120_000, pollMs = 3_000, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + waitMs;
  let last = null;
  while (Date.now() <= deadline) {
    try {
      const res = await fetchImpl(url, { cache: 'no-store' });
      if (res.ok) {
        const body = await res.json();
        last = body?.git_sha ?? null;
        if (body?.status === 'ok' && (!expectedSha || shaMatches(last, expectedSha))) {
          return { url, ok: true, status: res.status, git_sha: last };
        }
      } else {
        last = `HTTP ${res.status}`;
      }
    } catch (err) {
      last = err.message;
    }
    if (Date.now() + pollMs > deadline) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { url, ok: false, expected: expectedSha, actual: last };
}

export async function signInSupabase({ supabaseUrl, anonKey, email, password, fetchImpl = fetch }) {
  const base = supabaseUrl.replace(/\/$/, '');
  const res = await fetchImpl(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const code = detail?.error_code || detail?.error || detail?.msg || detail?.message || '';
    throw new Error(`Supabase password sign-in failed (${res.status}${code ? `: ${code}` : ''})`);
  }
  const session = await res.json();
  return { key: supabaseStorageKey(base), session };
}

async function signInTesterInBrowser(context, { apiUrl, testerKey, target, timeoutMs }) {
  const exchanged = await exchangeTesterKey({ apiUrl, testerKey, target, mode: 'link' });
  if (!exchanged?.sign_in_url) {
    throw new Error(`Test account exchange for ${target} did not return a sign_in_url`);
  }
  const authPage = await context.newPage();
  try {
    await authPage.goto(exchanged.sign_in_url, { waitUntil: 'load' });
    await authPage.waitForFunction(
      () => (
        window.location.pathname !== '/_commons/tester-login'
        && window.location.pathname !== '/account/tester-login'
      ) || Boolean(document.querySelector('[role="alert"]')),
      null,
      { timeout: timeoutMs },
    );
    const alertText = await authPage.evaluate(() => document.querySelector('[role="alert"]')?.textContent?.trim() || '');
    if (alertText) {
      throw new Error(`Test account sign-in failed for ${target}: ${alertText}`);
    }
    await authPage.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
  } finally {
    await authPage.close();
  }
}

async function verifyRoutesInBrowser(urls, { sessionInjection, testerAuth, timeoutMs, requireWebMcp }) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const results = [];
  const signedInTargets = new Set();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: 'UTC' });
    context.setDefaultTimeout(timeoutMs);
    context.setDefaultNavigationTimeout(timeoutMs);
    await context.addInitScript({ content: buildWebMcpInitScript(sessionInjection) });

    for (const url of urls) {
      if (testerAuth) {
        const target = resolveTesterTarget(url, testerAuth.appsDomain);
        if (target && !signedInTargets.has(target)) {
          await signInTesterInBrowser(context, {
            apiUrl: testerAuth.apiUrl,
            testerKey: testerAuth.testerKey,
            target,
            timeoutMs,
          });
          signedInTargets.add(target);
        }
      }
      const page = await context.newPage();
      const consoleErrors = [];
      const pageErrors = [];
      const httpErrors = [];
      const requestFailures = [];

      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('requestfailed', (req) => {
        requestFailures.push({ url: req.url(), error: req.failure()?.errorText ?? 'failed' });
      });
      page.on('response', (res) => {
        if (res.status() >= 400) {
          httpErrors.push({ url: res.url(), status: res.status(), method: res.request().method() });
        }
      });

      const response = await page.goto(url, { waitUntil: 'load' });
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);

      const webmcpTools = await page.evaluate(() => [...(window.__liveWebMcpTools?.keys() ?? [])].sort());
      let snapshotCount = null;
      if (webmcpTools.includes('snapshot')) {
        const snap = await page.evaluate(async () => {
          const tool = window.__liveWebMcpTools.get('snapshot');
          return tool.execute({});
        });
        snapshotCount = Array.isArray(snap) ? snap.length : (snap ? 1 : 0);
      }

      const overflow = await page.evaluate(() => {
        const el = document.documentElement;
        return el.scrollWidth > window.innerWidth + 1;
      });

      const status = response?.status() ?? 0;
      const webmcpOk = !requireWebMcp || webmcpTools.length > 0;
      const ok = status >= 200 && status < 400
        && consoleErrors.length === 0
        && pageErrors.length === 0
        && httpErrors.length === 0
        && requestFailures.length === 0
        && !overflow
        && webmcpOk;

      results.push({
        url,
        ok,
        status,
        webmcpTools,
        snapshotCount,
        overflow,
        consoleErrors,
        pageErrors,
        httpErrors,
        requestFailures,
      });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const shaResults = [];
  for (const url of opts.shaUrls) {
    shaResults.push(await waitForSha(url, opts.expectSha, { waitMs: opts.waitMs, pollMs: opts.pollMs }));
  }

  let sessionInjection = null;
  let testerAuth = null;
  let authMode = null;
  if (opts.auth) {
    const authConfig = resolveAuthConfig(process.env);
    authMode = authConfig.mode;
    if (authConfig.mode === 'tester-key') {
      testerAuth = authConfig;
    } else {
      sessionInjection = await signInSupabase({
        supabaseUrl: authConfig.supabaseUrl,
        anonKey: authConfig.anonKey,
        email: authConfig.email,
        password: authConfig.password,
      });
    }
  }

  const routeResults = (!opts.httpOnly && opts.urls.length > 0)
    ? await verifyRoutesInBrowser(opts.urls, {
        sessionInjection,
        testerAuth,
        timeoutMs: opts.timeoutMs,
        requireWebMcp: opts.requireWebMcp,
      })
    : [];

  const ok = shaResults.every((r) => r.ok) && routeResults.every((r) => r.ok);
  console.log(JSON.stringify({ ok, authenticated: Boolean(authMode), authMode, shaResults, routeResults }, null, 2));
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  });
}
