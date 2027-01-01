import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { blobRoutes, clearReleaseCache } from '../src/blobs.ts';
import { IMMUTABLE_BLOB_CACHE, RELEASE_FORMAT, computeReleaseId } from '../src/release.ts';

const ALICE = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', role: 'owner' };
const BOB = { id: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee', role: 'member' };
const SHA_CLIP = '1'.repeat(64);
const SHA_ALICE = '2'.repeat(64);
const SHA_BOB = '3'.repeat(64);

function makeMemoryR2(initial = {}) {
  const store = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    store,
    async head(key) {
      calls.push(['head', key]);
      const item = store.get(key);
      if (!item) return null;
      return { size: item.bytes.byteLength, httpMetadata: { contentType: item.type } };
    },
    async get(key, options) {
      calls.push(['get', key, options]);
      const item = store.get(key);
      if (!item) return null;
      let slice = item.bytes;
      if (options?.range && typeof options.range === 'object' && 'offset' in options.range) {
        const start = options.range.offset ?? 0;
        const length = options.range.length ?? (item.bytes.byteLength - start);
        slice = item.bytes.subarray(start, start + length);
      }
      return {
        size: item.bytes.byteLength,
        httpMetadata: { contentType: item.type },
        body: slice,
        async json() {
          return JSON.parse(new TextDecoder().decode(slice));
        },
      };
    },
  };
}

beforeEach(() => clearReleaseCache());

test('serves 200, Range 206, suffix Range, 416, and HEAD with immutable headers', async () => {
  const payload = new TextEncoder().encode('0123456789abcdef');
  const r2 = makeMemoryR2({
    [`app/${SHA_CLIP}`]: { bytes: payload, type: 'audio/mpeg' },
  });
  const env = { BLOBS: r2 };

  const full = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`), ALICE);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('cache-control'), IMMUTABLE_BLOB_CACHE);
  assert.equal(full.headers.get('etag'), `"${SHA_CLIP}"`);
  assert.equal(full.headers.get('content-type'), 'audio/mpeg');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(await full.text(), '0123456789abcdef');

  const probe = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`, {
    headers: { Range: 'bytes=0-1' },
  }), ALICE);
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get('content-range'), 'bytes 0-1/16');
  assert.equal(probe.headers.get('content-length'), '2');
  assert.equal(await probe.text(), '01');

  const suffix = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`, {
    headers: { Range: 'bytes=-4' },
  }), ALICE);
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 12-15/16');
  assert.equal(await suffix.text(), 'cdef');

  const badRange = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`, {
    headers: { Range: 'bytes=99-120' },
  }), ALICE);
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers.get('content-range'), 'bytes */16');
  assert.equal(badRange.headers.get('cache-control'), 'private, no-store');

  const head = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`, {
    method: 'HEAD',
  }), ALICE);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '16');
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(head.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(head.body, null);

  // RFC 9110 edge cases: unknown unit & multi-range -> 200; case-insensitive BYTES= & UINT64_MAX end -> 206; 0-byte -> 416
  const unknownUnit = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`, {
    headers: { Range: 'items=0-5' },
  }), ALICE);
  assert.equal(unknownUnit.status, 200);

  const multiRange = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`, {
    headers: { Range: 'bytes=0-1, 4-5' },
  }), ALICE);
  assert.equal(multiRange.status, 200);

  const hugeEnd = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`, {
    headers: { Range: 'BYTES=10-18446744073709551615' },
  }), ALICE);
  assert.equal(hugeEnd.status, 206);
  assert.equal(hugeEnd.headers.get('content-range'), 'bytes 10-15/16');
  assert.equal(await hugeEnd.text(), 'abcdef');

  const emptySha = '9'.repeat(64);
  r2.store.set(`app/${emptySha}`, { bytes: new Uint8Array(0), type: 'application/octet-stream' });
  const zeroRange = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${emptySha}`, {
    headers: { Range: 'bytes=0-0' },
  }), ALICE);
  assert.equal(zeroRange.status, 416);
  assert.equal(zeroRange.headers.get('content-range'), 'bytes */0');
});

test('enforces auth, strict digest validation before touching R2, and per-user /me isolation', async () => {
  const r2 = makeMemoryR2({
    [`user/${ALICE.id}/${SHA_ALICE}`]: { bytes: new TextEncoder().encode('alice-secret'), type: 'text/plain' },
    [`user/${BOB.id}/${SHA_BOB}`]: { bytes: new TextEncoder().encode('bob-secret'), type: 'text/plain' },
  });
  const env = { BLOBS: r2 };

  const unauth = await blobRoutes(env, new Request(`https://app.test/api/blobs/app/${SHA_CLIP}`), null);
  assert.equal(unauth.status, 401);

  const badDigest = await blobRoutes(env, new Request('https://app.test/api/blobs/app/not-a-sha'), ALICE);
  assert.equal(badDigest.status, 404);
  assert.equal(r2.calls.length, 0);

  const aliceOwn = await blobRoutes(env, new Request(`https://app.test/api/blobs/me/${SHA_ALICE}`), ALICE);
  assert.equal(aliceOwn.status, 200);
  assert.equal(await aliceOwn.text(), 'alice-secret');

  const aliceReadsBob = await blobRoutes(env, new Request(`https://app.test/api/blobs/me/${SHA_BOB}`), ALICE);
  assert.equal(aliceReadsBob.status, 404);
});

test('serves active channel release with no-store and 30s isolate memoization', async () => {
  const manifest = {
    format: RELEASE_FORMAT,
    app: 'sprout',
    channel: 'live',
    note: 'starter',
    files: { 'audio/a.mp3': { sha256: SHA_CLIP, bytes: 16, type: 'audio/mpeg', tier: 'r2' } },
    data: { packs: [] },
  };
  const relId = await computeReleaseId(manifest);
  const pointer = {
    format: 'cozy-channel/1',
    release: relId,
    history: [{ release: relId, activated_at: '2026-12-15T00:00:00Z' }],
  };
  const r2 = makeMemoryR2({
    'channels/live.json': { bytes: new TextEncoder().encode(JSON.stringify(pointer)), type: 'application/json' },
    [`releases/${relId}.json`]: { bytes: new TextEncoder().encode(JSON.stringify(manifest)), type: 'application/json' },
  });
  const env = { BLOBS: r2 };

  let clock = 1000;
  const res1 = await blobRoutes(env, new Request('https://app.test/api/release/live'), ALICE, () => clock);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('cache-control'), 'private, no-store');
  const body1 = await res1.json();
  assert.equal(body1.release, relId);
  assert.equal(r2.calls.length, 2);

  clock += 5_000;
  const res2 = await blobRoutes(env, new Request('https://app.test/api/release/live'), ALICE, () => clock);
  assert.equal(res2.status, 200);
  assert.equal(r2.calls.length, 2);

  const resFresh = await blobRoutes(env, new Request('https://app.test/api/release/live?fresh=1'), ALICE, () => clock);
  assert.equal(resFresh.status, 200);
  assert.equal(r2.calls.length, 4);
});
