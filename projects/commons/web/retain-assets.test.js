import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root, store, clock;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'retain-assets-'));
  store = join(root, 'store');
  mkdirSync(store);
  clock = 1_700_000_000;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// Starts a container of a release with these files.
function start(files, env = {}) {
  const assets = join(root, 'image');
  rmSync(assets, { recursive: true, force: true });
  mkdirSync(assets);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(assets, name), body);
  const known = new Set(releases());
  const { status, stdout, stderr } = spawnSync('sh', [resolve(process.cwd(), 'retain-assets.sh'), assets, store], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  // A minute passes between starts. A release that starts again is the newest again.
  for (const name of releases()) if (!known.has(name)) utimesSync(join(store, 'releases', name), clock, clock);
  clock += 60;
  return { status, stdout, stderr };
}
const list = name => (existsSync(join(store, name)) ? readdirSync(join(store, name)).sort() : []);
const releases = () => list('releases');
const kept = () => list('assets');
const release = (id, extra = {}) => ({ 'shared-AAAAAAAA.js': 'shared', [`page-0000000${id}.js`]: `page ${id}`, ...extra });

it('keeps the hashed files of earlier releases, and only those', () => {
  start(release(1, { 'page-00000001.js.gz': 'gz', 'boot.js': 'one', 'manifest.json': '{}' }));
  expect(start(release(2, { 'boot.js': 'two' }))).toMatchObject({ status: 0, stderr: '' });
  expect(kept()).toEqual(['page-00000001.js', 'page-00000001.js.gz', 'page-00000002.js', 'shared-AAAAAAAA.js']);
  expect(readFileSync(join(store, 'assets/page-00000001.js'), 'utf8')).toBe('page 1');
  expect(readdirSync(store)).not.toContain('work');
});

it('drops the oldest releases over the limit, but no file that a kept one shares', () => {
  for (const id of [1, 2, 3, 4]) start(release(id), { ASSET_STORE_RELEASES: '3' });
  expect(kept()).toEqual(['page-00000002.js', 'page-00000003.js', 'page-00000004.js', 'shared-AAAAAAAA.js']);
  expect(releases()).toHaveLength(3);
});

it('stays under the size limit, counts a shared file once, and always keeps the running release', () => {
  const half = 'x'.repeat(400 * 1024);
  const big = id => ({ 'shared-AAAAAAAA.js': half, [`page-0000000${id}.js`]: half });
  const limit = { ASSET_STORE_MIB: '1' };
  start(big(1), limit);
  start({ 'shared-AAAAAAAA.js': half, 'tiny-00000002.js': 'x' }, limit);
  expect(releases()).toHaveLength(2);
  start(big(3), limit);
  expect(kept()).toEqual(['page-00000003.js', 'shared-AAAAAAAA.js', 'tiny-00000002.js']);
  start({ 'huge-00000004.js': half.repeat(4) }, limit);
  expect(kept()).toEqual(['huge-00000004.js']);
});

it('takes no extra place for a restart, and counts a rollback as the newest', () => {
  start(release(1));
  start(release(1));
  expect(releases()).toHaveLength(1);
  start(release(2));
  start(release(1), { ASSET_STORE_RELEASES: '1' });
  expect(kept()).toEqual(['page-00000001.js', 'shared-AAAAAAAA.js']);
});

it('replaces a file that was cut off, and clears what an interrupted start and a dropped release left', () => {
  start(release(1));
  writeFileSync(join(store, 'assets/page-00000001.js'), '');
  writeFileSync(join(store, 'assets/orphan-00000009.js'), 'x');
  mkdirSync(join(store, 'work/new'), { recursive: true });
  writeFileSync(join(store, 'work/new/half-00000008.js'), 'x');
  expect(start(release(1)).status).toBe(0);
  expect(readFileSync(join(store, 'assets/page-00000001.js'), 'utf8')).toBe('page 1');
  expect(kept()).toEqual(['page-00000001.js', 'shared-AAAAAAAA.js']);
});

it('does nothing without a store', () => {
  rmSync(store, { recursive: true });
  expect(start(release(1))).toMatchObject({ status: 0, stderr: '' });
  expect(existsSync(store)).toBe(false);
});

it('leaves the store alone when the image has no hashed files', () => {
  start(release(1));
  expect(start({ 'boot.js': 'x' }).status).toBe(1);
  expect(kept()).toHaveLength(2);
});

it('runs before nginx, with a time limit, and cannot stop it from starting', () => {
  const dockerfile = readFileSync(resolve(process.cwd(), 'Dockerfile'), 'utf8');
  expect(dockerfile).toContain('COPY projects/commons/web/retain-assets.sh /usr/local/bin/retain-assets\n');
  expect(dockerfile).toMatch(/&& \{ timeout 30 sh \/usr\/local\/bin\/retain-assets \|\| echo '[^']+' >&2; \} && exec nginx/);
  const script = readFileSync(resolve(process.cwd(), 'retain-assets.sh'), 'utf8');
  const [, served] = readFileSync(resolve(process.cwd(), 'nginx.conf'), 'utf8').match(/location @other_release \{\s+root ([^;]+);/);
  expect(script).toContain(`store=\${2:-${served}}`);
});
