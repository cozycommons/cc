import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {COMMANDS} from '../src/commands.mjs';
import {EXIT, redact} from '../src/result.mjs';
import {CODE, bin, cozy, cozyJson} from './helpers.mjs';

test('the exit codes are the agreed ones', () => {
  assert.deepEqual(EXIT, {PASS: 0, FAIL: 1, INVALID: 2, INCONCLUSIVE: 3, AUTH_ERROR: 4});
});

test('the program itself prints one JSON document and sets the exit status', async () => {
  const [good, bad, wrong] = await Promise.all([
    bin(['perf', 'code', CODE, '--json']), bin(['perf', 'code', 'CZ-CJF7-A8W6', '--json']), bin(['perf', 'dance', '--json']),
  ]);
  assert.equal(good.code, 0);
  assert.equal(good.err, '');
  assert.deepEqual(JSON.parse(good.out), {
    command: 'perf code', verdict: 'PASS', exit_code: 0, photo_code: CODE, stage: 'download', error_class: 'stalled', trace_prefix: '4f3a91c', lookup: 'offline',
  });
  assert.equal(bad.code, 2);
  assert.equal(JSON.parse(bad.out).verdict, 'INVALID');
  assert.equal(wrong.code, 2);
  assert.match(JSON.parse(wrong.out).error, /Unknown command/);
});

test('help names every command, and every command has its own', async () => {
  const {code, out} = await cozy(['--help']);
  assert.equal(code, 0);
  for (const name of Object.keys(COMMANDS)) {
    assert.match(out, new RegExp(`^  ${name} `, 'm'));
    if (!COMMANDS[name].raw) assert.match((await cozy([name, '--help'])).out, new RegExp(`cozy perf ${name}`));
  }
  assert.equal((await bin([])).code, 2);
});

test('wrong use is INVALID for every command', async () => {
  const wrong = [
    ['code'], ['code', CODE, 'more'], ['code', CODE, '--bogus'], ['code', CODE, '--days', '0'], ['inbox'], ['inbox', '--severity', 'bad', '--api', 'http://127.0.0.1:1'],
    ['show'], ['show', 'stuck:bath-time'], ['repro'], ['repro', 'nonsense'], ['slo', '--app', 'dice'], ['slo', 'https://example.test'], ['slo', '--game', 'x'],
    ['slo', '--live', '--viewport', 'wide'], ['slo', '--live', 'http://example.test'], ['tail'], ['tail', '--limit', '1000', '--api', 'http://127.0.0.1:1'],
    ['verify', 'stuck:bath-time'], ['verify', 'stuck:bath-time', '--sha', 'main'], ['verify', CODE, '--sha', 'abcdef1'], ['query'], ['query', '--table'],
  ];
  for (const args of wrong) assert.equal((await cozyJson(args)).verdict, 'INVALID', args.join(' '));
});

test('an API must use https, and its address must hold no password', async () => {
  for (const url of ['http://example.test', 'ftp://127.0.0.1', 'https://ann:secret@example.test', 'nope']) {
    const {verdict, error} = await cozyJson(['tail', '--api', url]);
    assert.equal(verdict, 'INVALID');
    assert.doesNotMatch(error, /secret/);
  }
});

test('nothing private survives redaction, and plain addresses do', () => {
  const jwt = `eyJ${'a'.repeat(30)}.eyJ${'b'.repeat(30)}.${'c'.repeat(20)}`;
  const text = `at https://site.test/account/enter?code=s3cretc0de0000#t=${jwt} Bearer ${jwt} cct_abcdefgh12345 ann@example.test token=abcdefabcdef1234 https://site.test/arcade/w/wl.abc.def/x.mjs`;
  const clean = redact(text);
  for (const part of ['s3cretc0de', 'eyJ', 'cct_', 'ann@', 'abcdefabcdef', 'wl.abc']) assert.ok(!clean.includes(part), `${part} in ${clean}`);
  assert.match(clean, /https:\/\/site\.test\/account\/enter/);
  assert.match(clean, /x\.mjs/);
});

test('no option takes a token or a key as its value', async () => {
  for (const {options = {}} of Object.values(COMMANDS)) {
    for (const name of Object.keys(options)) assert.ok(!/^(token|key|secret|password)$/.test(name));
  }
  const {dependencies, devDependencies} = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(dependencies ?? devDependencies, undefined);
});
