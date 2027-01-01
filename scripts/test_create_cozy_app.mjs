import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseOptions, registerApp } from './create-cozy-app.mjs';

const owner = '11111111-1111-4111-8111-111111111111';
const options = parseOptions(['book-shelf', '--owner', owner]);

test('new projects default to singleton scope and skip registration without an owner', () => {
  assert.deepEqual(parseOptions(['book-shelf']), {
    slug: 'book-shelf', scope: 'singleton', owner: undefined, register: false,
  });
  assert.equal(parseOptions(['count', '--scope', 'user']).scope, 'user');
  assert.equal(parseOptions(['count', '--scope', 'singleton']).scope, 'singleton');
  assert.equal(parseOptions(['count', '--register', '--owner', owner]).register, true);
});

test('rejects invalid names, deployment selectors, malformed owners and ambiguous registration', () => {
  for (const args of [
    [], ['../other'], ['abc--d'], ['a-'], ['a'.repeat(31)], ['bad', 'slug'], ['apps'], ['cc-app-edge'],
    ['all'], ['edge'], ['count', '--owner', 'invalid'], ['count', '--scope', 'public'],
    ['count', '--register'], ['count', '--register', '--scope', 'user', '--owner', owner],
  ]) assert.throws(() => parseOptions(args), Error, args.join(' '));
});

function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), 'cozy-create-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const edge = join(repo, 'infra/apps/edge');
  mkdirSync(edge, { recursive: true });
  for (const file of ['apps.json', 'wrangler.jsonc']) {
    copyFileSync(join(import.meta.dirname, '../infra/apps/edge', file), join(edge, file));
  }
  return {
    repo,
    manifest: () => readFileSync(join(edge, 'apps.json'), 'utf8'),
    config: () => readFileSync(join(edge, 'wrangler.jsonc'), 'utf8'),
  };
}

test('registration adds a private manifest entry and matching bindings before MCP sync', (t) => {
  const { repo, manifest, config } = fixture(t);
  let synced = false;
  registerApp(repo, options, () => {
    const host = 'book-shelf.cozycommons.dev';
    assert.deepEqual(JSON.parse(manifest()).apps.at(-1), {
      slug: 'book-shelf', host, binding: 'BOOK_SHELF', project_dir: 'projects/book-shelf', owner, visibility: 'private',
    });
    const parsed = JSON.parse(config().replace(/^\s*\/\/.*$/gm, ''));
    assert.deepEqual(parsed.routes.at(-1), { pattern: host, custom_domain: true });
    assert.deepEqual(parsed.services.at(-1), { binding: 'BOOK_SHELF', service: 'book-shelf' });
    synced = true;
  });
  assert.ok(synced);
  assert.throws(() => registerApp(repo, options, assert.fail), /conflicts/);
  assert.throws(() => registerApp(repo, { ...options, slug: 'apps-domain' }, assert.fail), /conflicts/);
});

test('a sync error restores both edge files including comments', (t) => {
  const { repo, manifest, config } = fixture(t);
  const original = [manifest(), config()];
  assert.throws(() => registerApp(repo, options, () => { throw new Error('sync failed'); }), /sync failed/);
  assert.deepEqual([manifest(), config()], original);
});
