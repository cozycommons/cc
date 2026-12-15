import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RELEASE_FORMAT,
  blobUrl,
  canonicalJson,
  computeReleaseId,
  parseChannelPointer,
  parseReleaseManifest,
} from '../src/release.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

test('canonical release id is stable under key reordering', async () => {
  const m1 = {
    format: RELEASE_FORMAT,
    app: 'sprout',
    channel: 'live',
    note: 'v1',
    files: {
      'b.mp3': { sha256: SHA_B, bytes: 20, type: 'audio/mpeg', tier: 'r2' },
      'a.mp3': { sha256: SHA_A, bytes: 10, type: 'audio/mpeg', tier: 'r2' },
    },
    data: { z: 1, a: { y: 2, x: 3 } },
  };
  const m2 = {
    data: { a: { x: 3, y: 2 }, z: 1 },
    note: 'v1',
    channel: 'live',
    app: 'sprout',
    format: RELEASE_FORMAT,
    files: {
      'a.mp3': { tier: 'r2', type: 'audio/mpeg', bytes: 10, sha256: SHA_A },
      'b.mp3': { tier: 'r2', type: 'audio/mpeg', bytes: 20, sha256: SHA_B },
    },
  };
  assert.equal(canonicalJson(m1), canonicalJson(m2));
  assert.equal(await computeReleaseId(m1), await computeReleaseId(m2));
});

test('manifest parser rejects traversal paths, bad digests, and unknown tiers', () => {
  const base = {
    format: RELEASE_FORMAT,
    app: 'sprout',
    channel: 'live',
    note: '',
    files: {},
    data: {},
  };
  for (const badPath of ['/abs.mp3', '../escape.mp3', 'a/../b.mp3', 'a\\b.mp3', 'a//b.mp3', 'a\u0000b']) {
    assert.throws(() => parseReleaseManifest({
      ...base,
      files: { [badPath]: { sha256: SHA_A, bytes: 1, type: 'audio/mpeg', tier: 'r2' } },
    }));
  }
  assert.throws(() => parseReleaseManifest({
    ...base,
    files: { 'a.mp3': { sha256: 'not-hex', bytes: 1, type: 'audio/mpeg', tier: 'r2' } },
  }));
  assert.throws(() => parseReleaseManifest({
    ...base,
    files: { 'a.mp3': { sha256: SHA_A, bytes: 1, type: 'audio/mpeg', tier: 's3' } },
  }));
});

test('blobUrl and channel pointer enforce strict formats', () => {
  assert.equal(blobUrl(SHA_A), `/api/blobs/app/${SHA_A}`);
  assert.equal(blobUrl(SHA_A, 'me'), `/api/blobs/me/${SHA_A}`);
  assert.throws(() => blobUrl('bad'));

  const ptr = parseChannelPointer({
    format: 'cozy-channel/1',
    release: SHA_A,
    history: [{ release: SHA_A, activated_at: '2026-12-15T00:00:00Z' }],
  });
  assert.equal(ptr.release, SHA_A);
});
