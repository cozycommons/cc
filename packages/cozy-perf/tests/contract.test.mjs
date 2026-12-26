import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { ERROR_CLASSES, STAGE_LIMITS_MS, STAGES } from '../src/index.mjs';
import { schema } from './schema.mjs';

test('the browser code and schema.json agree', () => {
  assert.deepEqual(STAGES, schema.stages);
  assert.deepEqual(ERROR_CLASSES, schema.errorClasses);
  assert.deepEqual(STAGE_LIMITS_MS, schema.stageLimitsMs);
  const { bits, field, alphabet } = schema.photoCode;
  assert.deepEqual([schema.stages.length, schema.errorClasses.length], [2 ** bits.stage, 2 ** bits.errorClass]);
  assert.equal(bits.stage + bits.errorClass + bits.trace + bits.checksum, 40);
  assert.deepEqual([new Set(alphabet).size, field], [32, 32]);
});

test('every list a field names exists', () => {
  for (const { properties } of [schema.LoadEvent, schema.ServerEvent]) {
    for (const rule of Object.values(properties)) if (rule['x-enum']) assert.ok(Array.isArray(schema[rule['x-enum']]));
  }
});

test('the whole library is at most 4096 bytes gzipped, and needs nothing else', () => {
  const folder = new URL('../src/', import.meta.url);
  const sources = readdirSync(folder).filter((name) => name.endsWith('.mjs')).sort().map((name) => readFileSync(new URL(name, folder), 'utf8'));
  const size = gzipSync(sources.join(''), { level: 9 }).length;
  assert.ok(size <= 4096, `${size} bytes`);
  const imported = sources.flatMap((source) => [...source.matchAll(/from '([^']+)'/g)].map(([, from]) => from));
  assert.ok(imported.every((from) => from.startsWith('./')), imported.join());
  const { dependencies = {} } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(dependencies, {});
});
