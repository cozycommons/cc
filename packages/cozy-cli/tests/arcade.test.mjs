import assert from 'node:assert/strict';
import test from 'node:test';
import {main} from '../src/main.mjs';
import {serve} from './helpers.mjs';

const digest = 'b'.repeat(64);
const output = `Built /tmp/candidate.tar.gz (42 bytes, sha256=${digest})\n`;
const preview_url = 'https://example.test/arcade?v=' + digest;

async function fixture(t, mockSdk = () => output, reportedDigest = digest, {
  scopes = ['arcade:release'], games = [{id: 'sprint'}, {id: 'battle'}], view = {status: 1, stderr: 'release not found'}, failure,
} = {}) {
  const api = await serve(t, ({url, body}) => {
    if (url.pathname.endsWith('/whoami')) return {json: {auth_type: 'cli', role: 'admin', scopes}};
    if (url.pathname === '/health') return {json: {status: 'ok'}};
    if (url.pathname.endsWith('/versions')) return {json: {active: digest, versions: [{digest, active: true, games: [{id: 'sprint'}, {id: 'battle'}]}]}};
    if (url.pathname.endsWith('/prune')) return {json: {pruned_versions: []}};
    if (url.pathname.endsWith('/activate')) return {json: JSON.parse(body)};
    if (url.pathname.endsWith('/github')) {
      const {activate, dry_run} = JSON.parse(body);
      return {json: {digest: reportedDigest, games, dry_run, preview_url, staged: !activate && !dry_run, active: activate && !dry_run}};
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
        if (command === 'gh') return argv[1] === 'view' ? view : {status: 0};
        if (argv[0] === '-c') return {status: 0, stdout: JSON.stringify({repo: 'example/games', commit: 'a'.repeat(40)})};
        return failure ?? {status: 0, stdout: mockSdk(argv)};
      },
    });
    assert.ok(!(out + err).includes('fixture-credential'));
    assert.ok(api.asked.every(request => request.auth === 'Bearer fixture-credential'));
    return {code, out, err};
  }
  return {api, calls, invoke};
}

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
  assert.deepEqual(api.asked.map(r => r.path), ['/cli/auth/whoami']);
});

test('older CD runners upload only and leave HTTPS activation to the CLI', async t => {
  const {api, calls, invoke} = await fixture(t, args => args.includes('--help') ? '--no-activate' :
    output + '{"action":"released","tag":"v1"}');
  assert.equal((await invoke('cd')).code, 0);
  assert.deepEqual(calls[1].argv.slice(1), ['--no-activate']);
  assert.equal(calls[1].options.env.COZY_TOKEN, undefined);
  assert.deepEqual(api.asked.filter(r => r.body).map(r => JSON.parse(r.body).dry_run), [true, false]);
});

test('stage checks scopes and an unused tag, then creates a prerelease without replacing any assets', async t => {
  const {api, calls, invoke} = await fixture(t, undefined, digest, {scopes: ['arcade:stage']});
  const result = await invoke('stage', '--tag', 'stage-1', '--base-gh-release', 'v1');
  assert.equal(result.code, 0);
  assert.ok(result.out.includes(preview_url));
  assert.deepEqual(calls[1].argv, ['release', 'view', 'stage-1', '--repo', 'example/games']);
  assert.deepEqual(calls[2].argv.slice(-2), ['--base-gh-release', 'v1']);
  assert.deepEqual(calls[3].argv.slice(0, 3), ['release', 'create', 'stage-1']);
  assert.ok(calls[3].argv.includes('--prerelease'));
  assert.ok(calls.every(call => !call.options.env.COZY_TOKEN && !call.argv.includes('--clobber') && !call.argv.includes('--gh-release')));
  assert.deepEqual(api.asked.map(r => r.path), ['/cli/auth/whoami', '/arcade/package/github']);
  assert.deepEqual(JSON.parse(api.asked[1].body), {tag: 'stage-1', sha256: digest, activate: false, dry_run: false, allow_prerelease: false});
});

test('publish validates the exact digest and live game list before activating', async t => {
  const {api, calls, invoke} = await fixture(t);
  assert.equal((await invoke('publish', '--tag', 'v1')).code, 0);
  assert.equal(calls[0].argv[2], 'main');
  assert.ok(calls[3].argv.includes('--target'));
  assert.deepEqual(api.asked.map(r => r.path), ['/cli/auth/whoami', '/arcade/package/github', '/arcade/package/versions', '/arcade/package/github']);
  assert.deepEqual(api.asked.filter(r => r.body).map(req => JSON.parse(req.body)), [true, false].map(dry_run =>
    ({tag: 'v1', sha256: digest, activate: true, allow_prerelease: false, dry_run})));
});

test('invalid or occupied tags and ambiguous GitHub errors stop before a build', async t => {
  for (const view of [{status: 0}, {status: 1, stderr: 'repository not found'}, {status: 1, stderr: 'network error'}]) {
    const {calls, invoke} = await fixture(t, undefined, digest, {view});
    assert.equal((await invoke('stage', '--tag', 'v1')).code, 2);
    assert.equal((await invoke('publish', '--tag', '../bad')).code, 2);
    assert.equal(calls.length, 0);
    assert.notEqual((await invoke('stage', '--tag', 'stage-1')).code, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].argv[1], 'view');
  }
});

test('insufficient scope blocks any SDK or GitHub work', async t => {
  const {calls, invoke} = await fixture(t, undefined, digest, {scopes: ['arcade:stage']});
  for (const cmd of ['publish', 'cd']) assert.equal((await invoke(cmd)).code, 4);
  assert.equal(calls.length, 0);
});

test('dry runs only check the source, check tag availability and build locally', async t => {
  for (const cmd of ['stage', 'publish']) {
    const {api, calls, invoke} = await fixture(t);
    assert.equal((await invoke(cmd, '--dry-run')).code, 0);
    assert.deepEqual(api.asked.map(r => r.path), ['/cli/auth/whoami']);
    assert.equal(calls.length, 3);
    assert.equal(calls[1].argv[1], 'view');
    assert.deepEqual(calls[2].argv.slice(1, 2), ['--out']);
    assert.ok(!calls[2].argv.includes('--gh-release'));
  }
});

test('a mismatched validation digest or missing SDK digest stops publication', async t => {
  for (const stdout of [output, 'missing']) {
    const {api, invoke} = await fixture(t, () => stdout, 'a'.repeat(64));
    assert.equal((await invoke('publish')).code, 3);
    assert.ok(api.asked.every(r => !r.body || JSON.parse(r.body).dry_run));
  }
});

test('publish and CD refuse each missing live game unless explicitly allowed', async t => {
  for (const cmd of ['publish', 'cd']) {
    const {api, invoke} = await fixture(t, args => args.includes('--help') ? '--no-activate' :
      output + '{"action":"released","tag":"v1"}', digest, {games: [{id: 'sprint'}]});
    const refused = await invoke(cmd, '--allow-drop', 'unrelated');
    assert.equal(refused.code, 2);
    assert.match(refused.err, /battle/);
    assert.ok(api.asked.every(r => !r.body || JSON.parse(r.body).dry_run));
    assert.equal((await invoke(cmd, '--allow-drop', 'battle')).code, 0);
    assert.equal(JSON.parse(api.asked.at(-1).body).dry_run, false);
  }
});

test('SDK diagnostics show a bounded redacted tail', async t => {
  const {invoke} = await fixture(t, undefined, digest, {failure: {
    status: 1, stderr: 'x'.repeat(1500) + ' missing file czc_1234567890123456789 ghp_syntheticCredential',
  }});
  const {err, code} = await invoke('stage');
  assert.equal(code, 3);
  assert.match(err, /missing file/);
  assert.doesNotMatch(err, /123456789|syntheticCredential|x{501}/);
});
