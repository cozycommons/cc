import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {authStore} from '../src/authStore.mjs';
import {connection} from '../src/api.mjs';
import {redact} from '../src/result.mjs';
import {main} from '../src/main.mjs';
import {CODE, folder, serve} from './helpers.mjs';

const token = 'czc_' + randomBytes(32).toString('base64url');
const id = '00000000-0000-4000-a000-000000000001';
const key = {id, label: 'Studio', scopes: ['perf:read'], expires_at: null};
const login = {...key, token, api: 'https://example.test'};
const file = home => join(home, '.config', 'cozy', 'credentials.json');

async function invoke(args, store, env = {}) {
  let stdout = '', stderr = '';
  const code = await main([...args, '--json'], {
    store, env, sleep: async () => {}, out: {write: text => {stdout += text;}}, err: {write: text => {stderr += text;}},
  });
  assert.ok(!(stdout + stderr).includes(token));
  return {code, data: JSON.parse(stdout), stderr};
}

test('file login replaces credentials atomically with private permissions, then clears', async t => {
  const home = await folder(t);
  const store = authStore({home, platform: 'linux'});
  assert.equal(store.load(), null);
  assert.equal(store.save(login), 'file');
  assert.deepEqual(store.load(), login);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(home, '.config', 'cozy')).mode & 0o777, 0o700);
    assert.equal(statSync(file(home)).mode & 0o777, 0o600);
  }
  store.clear();
  assert.equal(store.load(), null);
});

test('login refuses a linked credential file and replaces only the link on save', {skip: process.platform === 'win32'}, async t => {
  const home = await folder(t);
  const store = authStore({home});
  const target = join(home, 'other.json');
  const dir = join(home, '.config', 'cozy');
  mkdirSync(dir, {recursive: true});
  chmodSync(dir, 0o755);
  writeFileSync(target, JSON.stringify({...login, label: 'Other'}), {mode: 0o600});
  symlinkSync(target, file(home));
  assert.throws(() => store.load(), /saved login/);
  store.save(login);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).label, 'Other');
  assert.deepEqual(store.load(), login);
});

test('saving through a linked credential directory leaves its target untouched', {skip: process.platform === 'win32'}, async t => {
  const home = await folder(t);
  const target = join(home, 'other');
  mkdirSync(target);
  chmodSync(target, 0o755);
  mkdirSync(join(home, '.config'));
  symlinkSync(target, join(home, '.config', 'cozy'));
  assert.throws(() => authStore({home}).save(login), /saved login/);
  assert.equal(statSync(target).mode & 0o777, 0o755);
  assert.throws(() => readFileSync(join(target, 'credentials.json')), {code: 'ENOENT'});
});

test('Keychain uses stdin, never a secret argument, and a locked keychain falls back to a private file', async t => {
  const home = await folder(t);
  const calls = [];
  let locked = false;
  const execute = (path, args, {input}) => {
    calls.push(args[0]);
    assert.ok(!args.join(' ').includes(token));
    if (locked) return {status: 1};
    if (args[0] === '-i') assert.ok(input.includes('dev.cozycommons.cozy-cli') && input.includes(token));
    return {status: 0, stdout: args[0] === 'find-generic-password' ? token : ''};
  };
  const store = authStore({home, platform: 'darwin', execute});
  assert.equal(store.save(login), 'keychain');
  assert.ok(!readFileSync(file(home), 'utf8').includes(token));
  assert.deepEqual(store.load(), login);
  store.clear();
  assert.ok(calls.includes('delete-generic-password'));
  locked = true;
  assert.equal(store.save(login), 'file');
  assert.deepEqual(store.load(), login);
});

test('token file, environment, and stored precedence, bound to the saved API', async t => {
  const home = await folder(t);
  const store = authStore({home, platform: 'linux'});
  store.save(login);
  const env = {COZY_TOKEN: 'new', COZY_PERF_TOKEN: 'old', COZY_PERF_KEY: 'key'};
  for (const name of ['flag', 'COZY_TOKEN_FILE', 'COZY_PERF_TOKEN_FILE']) {
    writeFileSync(join(home, name), name + '\n');
    if (name !== 'flag') env[name] = join(home, name);
  }
  const read = (values = {}) => connection({api: login.api, ...values}, {env, store, area: 'perf'}).token;
  assert.equal(read({'token-file': join(home, 'flag')}), 'flag');
  for (const name of ['COZY_TOKEN_FILE', 'COZY_PERF_TOKEN_FILE', 'COZY_PERF_TOKEN', 'COZY_PERF_KEY', 'COZY_TOKEN']) {
    assert.equal(read(), name.endsWith('FILE') ? name : env[name]);
    delete env[name];
  }
  assert.equal(read(), token);
  assert.deepEqual(connection({}, {env, store, area: 'perf'}), {api: login.api, token});
  const override = connection({}, {area: 'auth', env: {COZY_TOKEN: 'explicit'}, store: {load: () => assert.fail()}});
  assert.deepEqual(override, {api: 'https://api.cozycommons.dev', token: 'explicit'});
  assert.equal(read({api: 'https://elsewhere.test'}), '');
  assert.equal(redact('failed ' + token), 'failed …');
  assert.equal((await invoke(['auth', 'status', '--token=' + token], store)).code, 2);
});

test('login sends a hash, polls with its secret, and supports status, keys, perf, revoke and logout', async t => {
  const store = authStore({home: await folder(t), platform: 'linux'});
  let polls = 0;
  const verify_url = 'https://example.test/account#cli-approve?code=ABCD-EFGH';
  const api = await serve(t, ({url}) => {
    if (url.pathname === '/cli/auth/start') return {json: {challenge_id: id, expires_in: 600, user_code: 'ABCD-EFGH', verify_url}};
    if (url.pathname === '/cli/auth/poll') return {json: ++polls > 1 ? {...key, status: 'approved', token} : {status: 'pending'}};
    if (url.pathname === '/cli/auth/whoami') return {json: {...key, role: 'admin', user_id: 'user'}};
    if (url.pathname === '/cli/tokens') return {json: {tokens: [key]}};
    if (url.pathname.endsWith('/revoke')) return {json: {revoked: true}};
    if (url.pathname === '/arcade/telemetry/load') return {json: {games: {}, newest: []}};
    return null;
  });
  const result = await invoke(['auth', 'login', '--api', api.url, '--name', 'Studio', '--scope', 'perf:read', '--no-browser'], store);
  assert.equal(result.code, 0);
  assert.ok(result.stderr.includes(verify_url));
  const [start, first, second] = api.asked;
  assert.ok([start, first, second].every(call => call.method === 'POST' && !call.auth));
  assert.equal(first.body, second.body);
  const {poll_secret} = JSON.parse(first.body);
  assert.deepEqual(JSON.parse(start.body), {label: 'Studio', scopes: ['perf:read'], poll_token_hash: createHash('sha256').update(poll_secret).digest('hex')});
  assert.ok(!JSON.stringify(result).includes(poll_secret));
  assert.deepEqual(store.load(), {...login, api: api.url});
  for (const args of [['auth', 'status'], ['auth', 'keys'], ['perf', 'tail'], ['auth', 'revoke', id], ['auth', 'logout']]) {
    assert.equal((await invoke(args, store)).code, 0, args.join(' '));
    assert.equal(api.asked.at(-1).auth, 'Bearer ' + token);
  }
  assert.equal(api.asked.at(-1).path, '/cli/tokens/' + id + '/revoke');
  assert.equal(store.load(), null);
  store.save(login);
  assert.equal((await invoke(['auth', 'logout', '--local-only'], store)).code, 0);
  assert.equal(store.load(), null);
});

test('denied and expired challenges never save a credential', async t => {
  for (const status of [200, 410]) {
    const api = await serve(t, ({url}) => url.pathname.endsWith('start') ? {json: {
      user_code: 'ABCD-EFGH', verify_url: 'https://example.test/account#cli-approve?code=ABCD-EFGH', challenge_id: id, expires_in: 600,
    }} : {status, json: {status: 'denied'}});
    assert.equal((await invoke(['auth', 'login', '--api', api.url, '--no-browser'], {save: assert.fail})).code, 4);
  }
});

test('logout clears a stale login even when the server refuses it', async t => {
  const api = await serve(t, () => ({status: 401, json: {}}));
  const store = authStore({home: await folder(t), platform: 'linux'});
  store.save({...login, api: api.url});
  const result = await invoke(['auth', 'logout'], store, {COZY_TOKEN: 'override'});
  assert.equal(result.code, 4);
  assert.match(result.data.error, /Signed out locally/);
  assert.equal(api.asked[0].auth, 'Bearer ' + token);
  assert.equal(store.load(), null);
});

test('login and local logout recover from corrupt and insecure files', async t => {
  const home = await folder(t);
  const store = authStore({home, platform: 'linux'});
  for (const breakFile of [() => writeFileSync(file(home), '{'), () => chmodSync(file(home), 0o644)]) {
    store.save(login);
    breakFile();
    assert.throws(() => store.load(), /saved login/);
    store.save(login);
    assert.deepEqual(store.load(), login);
    assert.equal(statSync(file(home)).mode & 0o777, 0o600);
    breakFile();
    assert.equal((await invoke(['auth', 'logout', '--local-only'], store)).code, 0);
    assert.equal(store.load(), null);
  }
});

test('code and repro stay offline with a corrupt file, locked Keychain or insufficient scope', async t => {
  const home = await folder(t);
  const store = authStore({home, platform: 'darwin', execute: () => ({status: 1})});
  store.save(login);
  for (const content of ['{', JSON.stringify({keychain: 'locked', api: login.api}),
    JSON.stringify({...login, scopes: ['arcade:stage']})]) {
    writeFileSync(file(home), content);
    for (const command of ['code', 'repro']) {
      const result = await invoke(['perf', command, CODE], store);
      assert.equal(result.code, 0);
      if (command === 'code') assert.equal(result.data.lookup, 'offline');
    }
  }
});

test('poll retries network and server errors without issuing another challenge', async () => {
  let polls = 0;
  let saved;
  const code = await main(['auth', 'login', '--no-browser'], {
    env: {}, sleep: async () => {}, store: {save: data => {saved = data;}},
    out: {write() {}}, err: {write() {}},
    fetch: async url => {
      if (url.pathname.endsWith('/start')) return Response.json({
        user_code: 'ABCD-EFGH', verify_url: 'https://example.test/account#cli-approve?code=ABCD-EFGH', challenge_id: id, expires_in: 600,
      });
      polls++;
      if (polls === 1) throw new Error('connection lost');
      if (polls === 2) return new Response('', {status: 503});
      return Response.json({...key, status: 'approved', token});
    },
  });
  assert.equal(code, 0);
  assert.equal(polls, 3);
  assert.equal(saved.token, token);
});
