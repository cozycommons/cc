import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  classifyError, decodePhotoCode, encodePhotoCode, ERROR_CLASSES, formatIncidentStamp, newTraceId, STAGES, suggestPhotoCodes,
} from '../src/index.mjs';

const schema = JSON.parse(readFileSync(new URL('../schema.json', import.meta.url), 'utf8'));
const { alphabet } = schema.photoCode;
const symbolsOf = (code) => code.slice(3).replace('-', '');
const codeOf = (symbols) => `CZ-${symbols.slice(0, 4)}-${symbols.slice(4)}`;

const samples = STAGES.flatMap((stage) => ERROR_CLASSES.map((errorClass) => ({ stage, errorClass, trace: newTraceId() })));

test('a code holds its stage, error class and trace prefix', () => {
  for (const sample of [...samples, ...schema.photoCode.vectors]) {
    const code = encodePhotoCode(sample);
    assert.match(code, new RegExp(schema.photoCode.pattern));
    assert.deepEqual(decodePhotoCode(code), {
      ok: true, stage: sample.stage, errorClass: sample.errorClass, tracePrefix: sample.trace.slice(0, 7), normalized: code,
    });
  }
});

test('the vectors that every other decoder is tested with are right', () => {
  for (const { code, ...sample } of schema.photoCode.vectors) assert.equal(encodePhotoCode(sample), code);
});

test('every wrong symbol is caught', () => {
  let tried = 0;
  for (const sample of samples) {
    const symbols = symbolsOf(encodePhotoCode(sample));
    for (let at = 0; at < 8; at += 1) {
      for (const symbol of alphabet) {
        if (symbol === symbols[at]) continue;
        tried += 1;
        assert.equal(decodePhotoCode(codeOf(symbols.slice(0, at) + symbol + symbols.slice(at + 1))).reason, 'checksum');
      }
    }
  }
  assert.equal(tried, 128 * 8 * 31);
});

test('every swap of two symbols is caught, side by side or not', () => {
  let tried = 0;
  for (const sample of samples) {
    const symbols = [...symbolsOf(encodePhotoCode(sample))];
    for (let a = 0; a < 8; a += 1) {
      for (let b = a + 1; b < 8; b += 1) {
        if (symbols[a] === symbols[b]) continue;
        const swapped = [...symbols];
        [swapped[a], swapped[b]] = [swapped[b], swapped[a]];
        tried += 1;
        assert.equal(decodePhotoCode(codeOf(swapped.join(''))).reason, 'checksum');
      }
    }
  }
  assert.ok(tried > 3000);
});

test('case, spacing, a missing prefix, and O, I and L are read as meant', () => {
  const code = encodePhotoCode({ stage: 'auth', errorClass: 'timeout', trace: '0110110000000000' });
  assert.match(code, /0/);
  assert.match(code, /1/);
  const misread = code.replace(/0/g, 'O').replace('1', 'l');
  for (const text of [code.toLowerCase(), ` ${code.replaceAll('-', ' ')} `, symbolsOf(code), misread, `cz${symbolsOf(code)}`, code.replace('CZ', 'C2')]) {
    assert.equal(decodePhotoCode(text).normalized, code, text);
  }
});

test('what cannot be a code says why', () => {
  assert.deepEqual(decodePhotoCode('CZ-123'), { ok: false, reason: 'length' });
  assert.deepEqual(decodePhotoCode(''), { ok: false, reason: 'length' });
  assert.deepEqual(decodePhotoCode(undefined), { ok: false, reason: 'length' });
  assert.deepEqual(decodePhotoCode('CZ-UUUU-UUUU'), { ok: false, reason: 'symbol' });
});

test('a code beginning with its own C and Z keeps them', () => {
  const symbols = [...Array(4000)].map((_, n) => n.toString(16).padStart(4, '0'))
    .map((rest) => encodePhotoCode({ stage: 'download', errorClass: 'chunk_load', trace: `fc${rest}00` }));
  assert.ok(symbols.every((code) => decodePhotoCode(symbolsOf(code)).normalized === code));
  assert.equal(decodePhotoCode('CZCZCZCZ').reason, 'checksum');
});

test('a misread lookalike leads back to the code, ahead of other guesses', () => {
  const pairs = { 8: 'B', B: '8', 5: 'S', S: '5', 2: 'Z', Z: '2', 0: 'D', 1: '7', 7: '1' };
  let tried = 0;
  for (const sample of samples) {
    const symbols = symbolsOf(encodePhotoCode(sample));
    [...symbols].forEach((symbol, at) => {
      if (!pairs[symbol]) return;
      tried += 1;
      const found = suggestPhotoCodes(codeOf(symbols.slice(0, at) + pairs[symbol] + symbols.slice(at + 1)));
      assert.ok(found.slice(0, 5).includes(codeOf(symbols)), `${found} lacks ${codeOf(symbols)}`);
    });
  }
  assert.ok(tried > 200);
});

test('a swap, a wrong symbol, a missing one and an extra one all lead back to the code', () => {
  for (const sample of samples) {
    const symbols = symbolsOf(encodePhotoCode(sample));
    const swapped = symbols.slice(0, 2) + symbols[3] + symbols[2] + symbols.slice(4);
    const wrong = symbols.slice(0, 5) + alphabet[(alphabet.indexOf(symbols[5]) + 9) % 32] + symbols.slice(6);
    if (swapped !== symbols) assert.ok(suggestPhotoCodes(codeOf(swapped), 100).includes(codeOf(symbols)));
    assert.ok(suggestPhotoCodes(codeOf(wrong), 100).includes(codeOf(symbols)));
    assert.ok(suggestPhotoCodes(symbols.slice(0, 3) + symbols.slice(4), 300).includes(codeOf(symbols)));
    assert.ok(suggestPhotoCodes(`CZ-${symbols.slice(0, 4)}X${symbols.slice(4)}`, 300).includes(codeOf(symbols)));
  }
});

test('suggestions are valid, unlike each other, and none for a code that is right or hopeless', () => {
  const found = suggestPhotoCodes('CZ-CJF7-ABW5');
  assert.ok(found.length > 0 && found.length <= 12);
  assert.equal(new Set(found).size, found.length);
  assert.ok(found.every((code) => decodePhotoCode(code).ok));
  assert.deepEqual(suggestPhotoCodes(schema.photoCode.vectors[1].code), []);
  assert.deepEqual(suggestPhotoCodes('hello'), []);
  assert.deepEqual(suggestPhotoCodes('x'.repeat(5000)), []);
});

test('the stamp reads well in a photo', () => {
  assert.equal(formatIncidentStamp({ code: 'CZ-HKZ7-AE2J', at: Date.UTC(2026, 11, 26, 7, 9), build: '46c7eee108f59a' }), 'CZ-HKZ7-AE2J · 07:09 UTC · build 46c7eee');
  assert.equal(formatIncidentStamp({ code: 'CZ-HKZ7-AE2J', at: 0 }), 'CZ-HKZ7-AE2J · 00:00 UTC');
});

test('a bad stage or trace throws, and an unknown error class is unknown', () => {
  assert.throws(() => encodePhotoCode({ stage: 'nowhere', trace: newTraceId() }), TypeError);
  assert.throws(() => encodePhotoCode({ stage: 'warm', trace: 'xyz' }), TypeError);
  assert.equal(decodePhotoCode(encodePhotoCode({ stage: 'warm', errorClass: 'new', trace: newTraceId() })).errorClass, 'unknown');
});

test('errors sort into classes', () => {
  const named = (name, message = '') => Object.assign(new Error(message), { name });
  const cases = [
    [{ status: 401 }, 'auth_expired'], [{ status: 404 }, 'not_found'], [{ status: 503 }, 'overloaded'], [{ status: 429 }, 'overloaded'],
    [{ status: 422 }, 'http_4xx'], [{ status: 500 }, 'http_5xx'], [{ code: 'timeout' }, 'timeout'], [named('AbortError'), 'timeout'],
    [new TypeError('Failed to fetch dynamically imported module: /a.js'), 'chunk_load'], [new Error('Unable to preload CSS for /assets/a.css'), 'chunk_load'], [new TypeError('Failed to fetch'), 'network'],
    [new TypeError('Load failed'), 'network'], [named('QuotaExceededError'), 'storage'], [named('SyntaxError'), 'bad_data'],
    [new TypeError('x is undefined'), 'unknown'], [undefined, 'unknown'],
  ];
  for (const [error, expected] of cases) assert.equal(classifyError(error), expected, String(error?.message ?? JSON.stringify(error)));
});
