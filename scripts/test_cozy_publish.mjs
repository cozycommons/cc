import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  activateRelease,
  createR2Client,
  decodeXmlEntities,
  dryRunRelease,
  listChannel,
  parsePositiveIntEnv,
  pruneBlobs,
  publishRelease,
  rollbackRelease,
} from './cozy-publish.mjs';

function makeFakeR2Server({ failOnPutKey = null, pageSize = 1000, dropNextToken = false } = {}) {
  const objects = new Map();
  const deletes = [];
  let puts = 0;

  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const parts = parsed.pathname.split('/').filter(Boolean);
    const key = parts.slice(1).map(decodeURIComponent).join('/');

    if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      const prefix = parsed.searchParams.get('prefix') || '';
      const token = parsed.searchParams.get('continuation-token') || '';
      const offset = token ? Number(token.split('&')[0]) : 0;
      const items = [...objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const slice = items.slice(offset, offset + pageSize);
      const truncated = offset + pageSize < items.length;
      const nextTokenXml = truncated && !dropNextToken
        ? `<NextContinuationToken>${offset + pageSize}&amp;page=next</NextContinuationToken>`
        : '';
      const xml =
        '<ListBucketResult>' +
        slice.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.bytes.byteLength}</Size></Contents>`).join('') +
        `<IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>${nextTokenXml}</ListBucketResult>`;
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }

    if (method === 'HEAD') {
      const obj = objects.get(key);
      if (!obj) return new Response(null, { status: 404 });
      return new Response(null, { status: 200, headers: { 'content-length': String(obj.bytes.byteLength) } });
    }

    if (method === 'GET') {
      const obj = objects.get(key);
      if (!obj) return new Response('Not Found', { status: 404 });
      return new Response(obj.bytes, { status: 200, headers: { 'content-type': obj.type } });
    }

    if (method === 'PUT') {
      if (failOnPutKey && failOnPutKey(key, puts)) {
        return new Response('Injected failure', { status: 500 });
      }
      puts += 1;
      const bytes = typeof init.body === 'string' ? new TextEncoder().encode(init.body) : new Uint8Array(init.body);
      const type = init.headers?.['content-type'] || 'application/octet-stream';
      objects.set(key, { bytes, type });
      return new Response('', { status: 200 });
    }

    if (method === 'DELETE') {
      deletes.push(key);
      objects.delete(key);
      return new Response(null, { status: 204 });
    }

    return new Response('Unsupported', { status: 405 });
  }

  const r2 = createR2Client({
    accountId: 'test-acct',
    accessKeyId: 'test-key',
    secretAccessKey: 'test-secret',
    bucket: 'cozy-sprout-blobs',
    endpoint: 'https://r2.example.test',
    fetchImpl,
  });

  return { r2, objects, deletes, getPuts: () => puts };
}

function makeSourceDir(note, files, vault = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cozy-pub-'));
  mkdirSync(join(dir, 'files'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, 'files', rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  writeFileSync(join(dir, 'release.json'), JSON.stringify({ note, data: { note }, vault }));
  return dir;
}

test('publishes idempotently, supports activate/rollback, and rotates old blobs with prune', async t => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'cozy-repo-'));
  const dir1 = makeSourceDir('release 1', { 'audio/one.mp3': 'clip-one', 'audio/shared.mp3': 'shared' });
  const dir2 = makeSourceDir('release 2', { 'audio/two.mp3': 'clip-two', 'audio/shared.mp3': 'shared' });
  const dir3 = makeSourceDir('release 3', { 'audio/three.mp3': 'clip-three', 'audio/shared.mp3': 'shared' });
  t.after(() => {
    for (const d of [repoRoot, dir1, dir2, dir3]) rmSync(d, { recursive: true, force: true });
  });

  const { r2, objects } = makeFakeR2Server();

  const dry = await dryRunRelease({ slug: 'sprout', sourceDir: dir1, repoRoot, r2 });
  assert.equal(dry.new_blobs, 2);
  assert.equal(dry.over_budget, false);
  assert.equal(objects.size, 0);

  const pub1 = await publishRelease({ slug: 'sprout', sourceDir: dir1, repoRoot, r2, now: () => '2026-12-15T01:00:00Z' });
  assert.equal(pub1.created, true);
  assert.equal(pub1.uploaded_blobs, 2);
  assert.equal(pub1.activated, true);

  const pub1Again = await publishRelease({ slug: 'sprout', sourceDir: dir1, repoRoot, r2, now: () => '2026-12-15T01:05:00Z' });
  assert.equal(pub1Again.release, pub1.release);
  assert.equal(pub1Again.created, false);
  assert.equal(pub1Again.uploaded_blobs, 0);

  const pub2 = await publishRelease({ slug: 'sprout', sourceDir: dir2, repoRoot, r2, now: () => '2026-12-15T02:00:00Z' });
  assert.equal(pub2.uploaded_blobs, 1);

  const rolled = await rollbackRelease({ r2, channel: 'live', now: () => '2026-12-15T02:10:00Z' });
  assert.equal(rolled.release, pub1.release);

  const reactivated = await activateRelease({
    r2,
    channel: 'live',
    releasePrefix: pub2.release.slice(0, 12),
    now: () => '2026-12-15T02:20:00Z',
  });
  assert.equal(reactivated.release, pub2.release);

  const pub3 = await publishRelease({
    slug: 'sprout',
    sourceDir: dir3,
    repoRoot,
    r2,
    prune: true,
    keep: 2,
    now: () => '2026-12-15T03:00:00Z',
  });
  assert.equal(pub3.pruned.kept_releases, 2);
  assert.equal(pub3.pruned.deleted_blobs, 1);
  assert.equal(pub3.pruned.deleted_releases, 1);

  const listed = await listChannel({ r2, channel: 'live' });
  assert.equal(listed.active, pub3.release);

  const dryPrune = await pruneBlobs({ r2, keep: 1, dryRun: true });
  assert.equal(dryPrune.deleted_blobs, 1);
});

test('refuses in-repo sources, oversize files, over-budget publishes, and leaves channel untouched on mid-upload failure', async t => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'cozy-repo-'));
  const insideRepo = join(repoRoot, 'private-stuff');
  mkdirSync(join(insideRepo, 'files'), { recursive: true });
  writeFileSync(join(insideRepo, 'release.json'), JSON.stringify({ note: 'bad' }));

  const outside = makeSourceDir('big', { 'a.mp3': '0123456789', 'b.mp3': 'abcdefghij' });
  t.after(() => {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const { r2 } = makeFakeR2Server();
  await assert.rejects(
    () => dryRunRelease({ slug: 'sprout', sourceDir: insideRepo, repoRoot, r2 }),
    /inside public repo/,
  );

  await assert.rejects(
    () => dryRunRelease({ slug: 'sprout', sourceDir: outside, repoRoot, r2, maxFileBytes: 5 }),
    /exceeding 5-byte R2 cap/,
  );

  await assert.rejects(
    () => publishRelease({ slug: 'sprout', sourceDir: outside, repoRoot, r2, budgetBytes: 12 }),
    /free-tier budget/,
  );

  const failing = makeFakeR2Server({ failOnPutKey: (_key, count) => count === 1 });
  await assert.rejects(
    () => publishRelease({ slug: 'sprout', sourceDir: outside, repoRoot, r2: failing.r2 }),
    /R2 PUT .* failed \(500\)/,
  );
  assert.equal(failing.objects.has('channels/live.json'), false);
});

test('blocks ..-prefixed repo subdirs and symlinks into the repo, handles XML pagination, and deletes manifests before blobs', async t => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'cozy-repo-'));
  const dotdotInside = join(repoRoot, '..private');
  mkdirSync(join(dotdotInside, 'files'), { recursive: true });
  writeFileSync(join(dotdotInside, 'release.json'), JSON.stringify({ note: 'sneaky' }));

  const outsideWithSymlink = mkdtempSync(join(tmpdir(), 'cozy-sym-'));
  writeFileSync(join(outsideWithSymlink, 'release.json'), JSON.stringify({ note: 'symlinked' }));
  symlinkSync(join(dotdotInside, 'files'), join(outsideWithSymlink, 'files'));

  const dir1 = makeSourceDir('r1', { 'a.mp3': 'alpha' });
  const dir2 = makeSourceDir('r2', { 'b.mp3': 'beta' });
  const dirBeta = makeSourceDir('beta-channel', { 'a.mp3': 'alpha' });
  t.after(() => {
    for (const d of [repoRoot, outsideWithSymlink, dir1, dir2, dirBeta]) rmSync(d, { recursive: true, force: true });
  });

  const { r2, deletes } = makeFakeR2Server({ pageSize: 1 });
  await assert.rejects(
    () => dryRunRelease({ slug: 'sprout', sourceDir: dotdotInside, repoRoot, r2 }),
    /inside public repo/,
  );
  await assert.rejects(
    () => dryRunRelease({ slug: 'sprout', sourceDir: outsideWithSymlink, repoRoot, r2 }),
    /inside public repo/,
  );

  // Publish across two channels and verify paginated listing + multi-channel prune + manifest-before-blob delete order.
  await publishRelease({ slug: 'sprout', sourceDir: dir1, channel: 'live', repoRoot, r2 });
  await publishRelease({ slug: 'sprout', sourceDir: dir2, channel: 'live', repoRoot, r2 });
  await publishRelease({ slug: 'sprout', sourceDir: dirBeta, channel: 'staging', repoRoot, r2 });

  const prunedMulti = await pruneBlobs({ r2, keep: 1, dryRun: false });
  assert.equal(prunedMulti.deleted_releases, 1);
  assert.equal(prunedMulti.deleted_blobs, 0);

  // Now move staging off alpha so alpha becomes unreferenced and verify release manifest is deleted before leaf blob.
  await publishRelease({ slug: 'sprout', sourceDir: dir2, channel: 'staging', repoRoot, r2 });
  deletes.length = 0;
  const prunedAll = await pruneBlobs({ r2, keep: 1, dryRun: false });
  assert.equal(prunedAll.deleted_releases, 1);
  assert.equal(prunedAll.deleted_blobs, 1);
  assert.ok(deletes[0].startsWith('releases/'));
  assert.ok(deletes[1].startsWith('app/'));

  const brokenList = makeFakeR2Server({ pageSize: 1, dropNextToken: true });
  await brokenList.r2.putObject('app/a', '1', 'text/plain');
  await brokenList.r2.putObject('app/b', '2', 'text/plain');
  await assert.rejects(() => brokenList.r2.listObjects('app/'), /without NextContinuationToken/);

  assert.equal(decodeXmlEntities('a&amp;lt;b&#38;&#x26;'), 'a&lt;b&&');
  process.env.COZY_TEST_INT = '500MB';
  assert.throws(() => parsePositiveIntEnv('COZY_TEST_INT', 100), /positive integer/);
  delete process.env.COZY_TEST_INT;
});
