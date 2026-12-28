import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { ERROR_CLASSES, STAGE_LIMITS_MS, STAGES } from '../src/index.mjs';
import { problems, schema } from './schema.mjs';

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

test('what a failure adds is bounded in the schema', () => {
  const known = { v: 1, id: '0123456789abcdef', at: 1, trace: '4f3a91c07be2d568', stage: 'warm', status: 'stuck', app: 'kids' };
  const { LoadEvent } = schema;
  const added = ['error_detail', 'stack', 'failed_asset', 'breadcrumbs', 'device', 'play_ms'];
  assert.ok(added.every((name) => LoadEvent.properties[name] && !LoadEvent.required.includes(name)));
  assert.deepEqual(problems('LoadEvent', { ...known, error_detail: 'x'.repeat(240), breadcrumbs: ['+0.0s tap:a'], play_ms: 3_600_000 }), []);
  assert.deepEqual(problems('LoadEvent', { ...known, error_detail: 'x'.repeat(241), breadcrumbs: Array(13).fill('a') }), ['error_detail is too long', 'breadcrumbs is too long']);
  assert.deepEqual(problems('LoadEvent', { ...known, breadcrumbs: [5] }), ['breadcrumbs has a wrong item']);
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
