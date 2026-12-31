// @vitest-environment node
import { Buffer } from 'node:buffer';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createSha256, hashBytes, hashFile } from '../../../backend/arcade/game_web/cozy-sha256.mjs';
import {
  base64ToBytes, bytesToBase64, captureProfileToken, decodeProfileTokenClaims,
  formatBytes, parseProfileHash, profileTokenName,
} from '../../../backend/arcade/game_web/cozy-session.mjs';

const reference = bytes => createHash('sha256').update(bytes).digest('hex');

it.each([0, 1, 55, 56, 63, 64, 65, 119, 120, 128])('hashes %i bytes including padding and byte offsets', length => {
  const data = Uint8Array.from({ length: length + 7 }, (_, i) => i * 29);
  const bytes = data.subarray(3, 3 + length);
  const expected = reference(bytes);
  expect(hashBytes(bytes)).toBe(expected);
  expect(hashBytes(bytes.slice().buffer)).toBe(expected);
  expect(hashBytes(new DataView(data.buffer, 3, length))).toBe(expected);
});

it('handles reproducible unaligned splits and finalizes once', () => {
  const data = Uint8Array.from({ length: 65539 }, (_, i) => i * 17);
  let seed = 42;
  for (let trial = 0; trial < 8; trial++) {
    const hash = createSha256();
    for (let i = 0; i < data.length;) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const end = i + 1 + seed % 197;
      hash.update(data.subarray(i, end));
      i = end;
    }
    expect(hash.digestHex()).toBe(reference(data));
    expect(hash.digestHex()).toBe(reference(data));
    expect(() => hash.update(data)).toThrow(/finalized/);
  }
});

it('streams unaligned Blob slices and stops after an abort during a read', async () => {
  const data = new Uint16Array(8193).fill(1234);
  const file = new Blob([data]);
  expect(await hashFile(file, { chunkBytes: 111 })).toBe(reference(data));
  await expect(hashFile(file, { chunkBytes: 0 })).rejects.toThrow(RangeError);
  const controller = new AbortController();
  const slice = vi.spyOn(file, 'slice');
  const pending = hashFile(file, { signal: controller.signal, chunkBytes: 100 });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(slice).toHaveBeenCalledTimes(1);
  await expect(hashFile(new Blob(), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
});

it('decodes the prefixed HS256 JWT issued for web profiles, including Unicode', () => {
  const claims = { sub: 'tester', game: 'halo-ce', scope: 'arcade:web_profile', iat: 100, exp: 604900, name: 'Zoë 🚀' };
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const message = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
  const signature = createHmac('sha256', randomBytes(32)).update(message).digest('base64url');
  const token = 'wp.' + message + '.' + signature;
  expect(decodeProfileTokenClaims(token)).toEqual(claims);
  expect(profileTokenName(token)).toBe(claims.name);
  for (const invalid of ['', null, message + '.' + signature, 'wp.h.!!!.s', 'wp.h.W10.s']) {
    expect(decodeProfileTokenClaims(invalid)).toBeNull();
    expect(profileTokenName(invalid)).toBe('');
  }
});

it('takes only a web profile, preserving unrelated fragment encoding and the query', () => {
  const hash = '#relay=a%20b&profile=wp%2Etest&role=host';
  expect(parseProfileHash(hash)).toEqual({ token: 'wp.test', remainingHash: '#relay=a%20b&role=host', clean: true });
  expect(parseProfileHash('#role=guest')).toEqual({ token: '', remainingHash: '#role=guest', clean: false });
  for (const malformed of ['#profile=wl.other', '#profile=%ff']) expect(parseProfileHash(malformed).token).toBe('');
  const storage = { getItem: vi.fn(() => 'wp.saved'), setItem: vi.fn() };
  const history = { replaceState: vi.fn() };
  const location = { pathname: '/game/', search: '?play=1', hash };
  const capture = () => captureProfileToken({ storage, history, location, storageKey: 'game' });
  expect(capture()).toBe('wp.test');
  expect(storage.setItem).toHaveBeenCalledWith('game', 'wp.test');
  expect(history.replaceState).toHaveBeenCalledWith(null, '', '/game/?play=1#relay=a%20b&role=host');
  location.hash = '';
  expect(capture()).toBe('wp.saved');
  expect(history.replaceState).toHaveBeenCalledTimes(1);
});

it('cleans the address even when storage is blocked', () => {
  const denied = () => { throw new Error('blocked'); };
  const storage = { getItem: denied, setItem: denied };
  const history = { replaceState: vi.fn() };
  const location = { pathname: '/', search: '', hash: '#profile=wp.test' };
  expect(captureProfileToken({ storage, location, history })).toBe('wp.test');
  expect(history.replaceState).toHaveBeenCalledWith(null, '', '/');
  location.hash = '';
  expect(captureProfileToken({ storage, location, history })).toBe('');
});

it('converts large subarrays without exceeding the call stack', () => {
  const bytes = Uint8Array.from({ length: 300001 }, (_, i) => i).subarray(5);
  const encoded = bytesToBase64(bytes);
  expect(encoded).toBe(Buffer.from(bytes).toString('base64'));
  expect(Buffer.from(base64ToBytes(encoded)).equals(Buffer.from(bytes))).toBe(true);
});

it('uses decimal download units', () => {
  expect([0, 999, 1500, 1600000, 1234000000].map(formatBytes)).toEqual(['0 B', '999 B', '2 KB', '2 MB', '1.23 GB']);
});
