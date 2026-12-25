#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const DEFAULT_SUPABASE_URL = 'https://dhjnrnhjghsulbevfhno.supabase.co';
export const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_Td812RXXwRalE3wzkN17Ow_MDiEZuwG';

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

async function verifyRoutesInBrowser(urls, { sessionInjection, timeoutMs, requireWebMcp }) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const results = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: 'UTC' });
    context.setDefaultTimeout(timeoutMs);
    context.setDefaultNavigationTimeout(timeoutMs);
    await context.addInitScript({ content: buildWebMcpInitScript(sessionInjection) });

    for (const url of urls) {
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
  if (opts.auth) {
    const supabaseUrl = process.env.COZYCOMMONS_SUPABASE_URL || process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
    const anonKey = process.env.COZYCOMMONS_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY;
    const email = process.env.COZYCOMMONS_TEST_EMAIL || process.env.TEST_EMAIL;
    const password = process.env.COZYCOMMONS_TEST_PASSWORD || process.env.TEST_PASSWORD;
    if (!email || !password) {
      throw new Error('Auth mode requires COZYCOMMONS_TEST_EMAIL and COZYCOMMONS_TEST_PASSWORD');
    }
    sessionInjection = await signInSupabase({ supabaseUrl, anonKey, email, password });
  }

  const routeResults = (!opts.httpOnly && opts.urls.length > 0)
    ? await verifyRoutesInBrowser(opts.urls, {
        sessionInjection,
        timeoutMs: opts.timeoutMs,
        requireWebMcp: opts.requireWebMcp,
      })
    : [];

  const ok = shaResults.every((r) => r.ok) && routeResults.every((r) => r.ok);
  console.log(JSON.stringify({ ok, authenticated: Boolean(sessionInjection), shaResults, routeResults }, null, 2));
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  });
}
