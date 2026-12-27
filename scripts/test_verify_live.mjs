import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  buildWebMcpInitScript,
  exchangeTesterKey,
  parseArgs,
  resolveAuthConfig,
  resolveTesterTarget,
  shaMatches,
  signInSupabase,
  supabaseStorageKey,
  waitForSha,
} from './verify-live.mjs';

test('shaMatches accepts full or prefix matches and rejects unknown', () => {
  assert.equal(shaMatches('6c455768abcdef123456', '6c455768'), true);
  assert.equal(shaMatches('6c455768', '6c455768abcdef123456'), true);
  assert.equal(shaMatches('6c455768', '6C455768'), true);
  assert.equal(shaMatches('unknown', '6c455768'), false);
  assert.equal(shaMatches('aaaaaaa', 'bbbbbbb'), false);
});

test('supabaseStorageKey derives the sb-<ref>-auth-token key', () => {
  assert.equal(supabaseStorageKey('https://dhjnrnhjghsulbevfhno.supabase.co'), 'sb-dhjnrnhjghsulbevfhno-auth-token');
});

test('parseArgs collects sha urls, route urls, and flags', () => {
  const opts = parseArgs([
    '--expect-sha', '6c455768',
    '--sha-url', 'https://cozycommons.dev/version.json',
    '--url', 'https://cozycommons.dev/',
    '--auth',
    '--require-webmcp',
  ]);
  assert.equal(opts.expectSha, '6c455768');
  assert.deepEqual(opts.shaUrls, ['https://cozycommons.dev/version.json']);
  assert.deepEqual(opts.urls, ['https://cozycommons.dev/']);
  assert.equal(opts.auth, true);
  assert.equal(opts.requireWebMcp, true);
});

test('waitForSha polls until expected git_sha is live', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    const sha = calls < 2 ? 'oldsha1' : '6c455768abcdef';
    return { ok: true, status: 200, json: async () => ({ status: 'ok', git_sha: sha }) };
  };
  const res = await waitForSha('https://cozycommons.dev/version.json', '6c455768', {
    waitMs: 500,
    pollMs: 10,
    fetchImpl,
  });
  assert.equal(res.ok, true);
  assert.equal(res.git_sha, '6c455768abcdef');
  assert.equal(calls, 2);
});

test('signInSupabase exchanges email/password for storage key and session', async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://dhjnrnhjghsulbevfhno.supabase.co/auth/v1/token?grant_type=password');
    assert.equal(init.method, 'POST');
    return { ok: true, status: 200, json: async () => ({ access_token: 'tok', user: { email: 'test@cozycommons.dev' } }) };
  };
  const result = await signInSupabase({
    supabaseUrl: 'https://dhjnrnhjghsulbevfhno.supabase.co/',
    anonKey: 'sb_publishable_test',
    email: 'test@cozycommons.dev',
    password: 'secret',
    fetchImpl,
  });
  assert.equal(result.key, 'sb-dhjnrnhjghsulbevfhno-auth-token');
  assert.equal(result.session.access_token, 'tok');
});

test('live WebMCP shim supports promise-based tool registration and cleanup', async () => {
  const window = {};
  const document = {};
  const navigator = {};
  runInNewContext(buildWebMcpInitScript(), { window, document, navigator });

  await navigator.modelContext.registerTool({ name: 'snapshot', execute: () => ['visible control'] })
    .catch(assert.fail);
  assert.deepEqual(await window.__liveWebMcpTools.get('snapshot').execute({}), ['visible control']);
  await document.modelContext.unregisterTool('snapshot');
  assert.equal(window.__liveWebMcpTools.has('snapshot'), false);
});

test('buildWebMcpInitScript embeds session injection when provided', () => {
  const script = buildWebMcpInitScript({ key: 'sb-ref-auth-token', session: { access_token: 'tok' } });
  assert.match(script, /__liveWebMcpTools/);
  assert.match(script, /sb-ref-auth-token/);
});

test('resolveTesterTarget maps commons and standalone Cozy App hosts', () => {
  assert.equal(resolveTesterTarget('https://cozycommons.dev/fridge'), 'commons');
  assert.equal(resolveTesterTarget('https://www.cozycommons.dev/'), 'commons');
  assert.equal(resolveTesterTarget('https://chefs.cozycommons.dev/roast'), 'chefs');
  assert.equal(resolveTesterTarget('https://workout.cozycommons.dev/'), 'workout');
  assert.equal(resolveTesterTarget('https://apps.cozycommons.dev/'), null);
  assert.equal(resolveTesterTarget('https://chat.cozycommons.dev/'), null);
  assert.equal(resolveTesterTarget('https://example.com/'), null);
});

test('resolveAuthConfig prefers COZYCOMMONS_TESTER_KEY over legacy password credentials', () => {
  const tester = resolveAuthConfig({
    COZYCOMMONS_TESTER_KEY: 'cct_factory_test_key_1234',
    COZYCOMMONS_TEST_EMAIL: 'old@example.test',
    COZYCOMMONS_TEST_PASSWORD: 'old-password',
  });
  assert.equal(tester.mode, 'tester-key');
  assert.equal(tester.testerKey, 'cct_factory_test_key_1234');

  const legacy = resolveAuthConfig({
    COZYCOMMONS_TEST_EMAIL: 'old@example.test',
    COZYCOMMONS_TEST_PASSWORD: 'old-password',
  });
  assert.equal(legacy.mode, 'password');

  assert.throws(() => resolveAuthConfig({ COZYCOMMONS_TESTER_KEY: 'bad-prefix' }), /cct_/);
  assert.throws(() => resolveAuthConfig({}), /COZYCOMMONS_TESTER_KEY/);
});

test('exchangeTesterKey posts bearer key for a target sign-in link', async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://api.cozycommons.dev/account/test-accounts/exchange');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer cct_factory_key_1234');
    assert.deepEqual(JSON.parse(init.body), { target: 'chefs', mode: 'link' });
    return {
      ok: true,
      status: 200,
      json: async () => ({ sign_in_url: 'https://chefs.cozycommons.dev/_commons/tester-login#code=abc' }),
    };
  };
  const result = await exchangeTesterKey({
    testerKey: 'cct_factory_key_1234',
    target: 'chefs',
    fetchImpl,
  });
  assert.equal(result.sign_in_url, 'https://chefs.cozycommons.dev/_commons/tester-login#code=abc');
});
