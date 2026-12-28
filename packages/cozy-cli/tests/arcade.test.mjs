import assert from 'node:assert/strict';
import test from 'node:test';
import {main} from '../src/main.mjs';
import {serve} from './helpers.mjs';

const digest = 'b'.repeat(64);
const output = `Built /tmp/candidate.tar.gz (42 bytes, sha256=${digest})\n`;
const preview_url = 'https://example.test/arcade?v=' + digest;

async function fixture(t, mockSdk = () => output, reportedDigest = digest) {
  const api = await serve(t, ({url, body}) => {
    if (url.pathname === '/health') return {json: {status: 'ok'}};
    if (url.pathname.endsWith('/versions')) return {json: {active: digest, versions: [{digest, active: true}]}};
    if (url.pathname.endsWith('/prune')) return {json: {pruned_versions: []}};
    if (url.pathname.endsWith('/activate')) return {json: JSON.parse(body)};
    if (url.pathname.endsWith('/github')) {
      const {activate, dry_run} = JSON.parse(body);
      return {json: {digest: reportedDigest, dry_run, preview_url, staged: !activate && !dry_run, active: activate && !dry_run}};
    }
  });
  const calls = [];
  async function invoke(...args) {
    let out = '', err = '';
    const code = await main(['arcade', ...args, '--api', api.url], {
      env: {COZY_TOKEN: 'fixture-credential'}, store: {load: () => null},
      out: {write: text => {out += text;}}, err: {write: text => {err += text;}},
      run: async (command, argv, options) => {
        calls.push({command, argv, options});
        return {status: 0, stdout: mockSdk(argv)};
      },
    });
    assert.ok(!(out + err).includes('fixture-credential'));
    assert.ok(api.asked.every(request => request.auth === 'Bearer fixture-credential'));
    return {code, out, err};
  }
  return {api, calls, invoke};
}

test('stage uploads a prerelease without SDK activation and prints the preview', async t => {
  const {api, calls, invoke} = await fixture(t);
  const result = await invoke('stage', '--tag', 'test-1', '--base-gh-release', 'v1');
  assert.equal(result.code, 0);
  assert.ok(result.out.includes(preview_url));
  assert.deepEqual(calls[0].argv.slice(1), ['--allow-non-main', '--gh-release', 'test-1', '--base-gh-release', 'v1']);
  assert.equal(calls[0].options.env.COZY_TOKEN, undefined);
  assert.equal(api.asked.length, 1);
  assert.deepEqual(JSON.parse(api.asked[0].body), {tag: 'test-1', sha256: digest, activate: false, dry_run: false, allow_prerelease: false});
});

test('publish validates the same digest before activation and defaults to clean main', async t => {
  const {api, calls, invoke} = await fixture(t);
  assert.equal((await invoke('publish', '--tag', 'v1')).code, 0);
  assert.deepEqual(calls[0].argv.slice(1), ['--gh-release', 'v1']);
  assert.deepEqual(api.asked.map(req => JSON.parse(req.body)), [true, false].map(dry_run =>
    ({tag: 'v1', sha256: digest, activate: true, allow_prerelease: false, dry_run})));
  assert.equal((await invoke('publish', '--allow-non-main', '--dry-run')).code, 0);
  assert.ok(calls[1].argv.includes('--allow-non-main'));
  assert.equal(api.asked.length, 3);
  assert.equal(JSON.parse(api.asked[2].body).allow_prerelease, true);
  assert.equal((await invoke('stage', '--dry-run')).code, 0);
  assert.equal(api.asked.length, 4);
  assert.equal(JSON.parse(api.asked[3].body).dry_run, true);
});

test('a mismatched validation digest stops publication', async t => {
  const {api, invoke} = await fixture(t, () => output, 'a'.repeat(64));
  assert.equal((await invoke('publish')).code, 3);
  assert.equal(api.asked.length, 1);
  assert.equal(JSON.parse(api.asked[0].body).dry_run, true);
});

test('bad tags and missing SDK digests never trigger activation', async t => {
  const {api, calls, invoke} = await fixture(t, () => 'no archive');
  assert.equal((await invoke('stage', '--tag', '../bad')).code, 2);
  assert.equal((await invoke('publish')).code, 3);
  assert.equal(calls.length, 1);
  assert.equal(api.asked.length, 0);
});

test('status, versions, rollback, and prune preserve route parameters', async t => {
  const {api, invoke} = await fixture(t);
  assert.match((await invoke('status')).out, /Health: ok/);
  assert.match((await invoke('versions')).out, /active/);
  assert.equal((await invoke('rollback', digest, '--dry-run')).code, 0);
  assert.equal((await invoke('prune', '--keep', '3', '--dry-run')).code, 0);
  assert.deepEqual(api.asked.map(r => r.path), ['/health', '/arcade/package/versions', '/arcade/package/versions',
    '/arcade/package/activate', '/arcade/package/prune']);
  assert.deepEqual(JSON.parse(api.asked[3].body), {digest, dry_run: true});
  assert.deepEqual(api.asked[4].query, {keep_recent: '3', dry_run: 'true'});
  assert.equal((await invoke('prune', '--keep', '21')).code, 2);
  assert.equal((await invoke('rollback', '123')).code, 2);
});

test('cd passes the API and auth to a CLI-aware SDK without a token argument', async t => {
  const {api, calls, invoke} = await fixture(t, args => args.includes('--help') ? '--via-cozy-cli --api API' : '{"action":"seeded"}');
  assert.equal((await invoke('cd', '--force', '--seed', '--dry-run')).code, 0);
  assert.deepEqual(calls[1].argv.slice(1), ['--via-cozy-cli', '--dry-run', '--force', '--seed-current', '--api', api.url]);
  assert.equal(calls[1].options.env.COZY_TOKEN, 'fixture-credential');
  assert.equal(api.asked.length, 0);
});

test('older CD runners upload only and leave HTTPS activation to the CLI', async t => {
  const {api, calls, invoke} = await fixture(t, args => args.includes('--help') ? '--no-activate' :
    output + '{"action":"released","tag":"v1"}');
  assert.equal((await invoke('cd')).code, 0);
  assert.deepEqual(calls[1].argv.slice(1), ['--no-activate']);
  assert.equal(calls[1].options.env.COZY_TOKEN, undefined);
  assert.deepEqual(api.asked.map(r => JSON.parse(r.body).dry_run), [true, false]);
});
