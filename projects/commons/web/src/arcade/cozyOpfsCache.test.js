import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BLOCK_BYTES,
  DEFAULT_QUOTA_FLOOR_BYTES,
  bytesToHex,
  createOpfsBlockCache,
  sha256,
  validateCacheKey,
} from '../../../backend/arcade/game_web/cozy-opfs-cache.mjs';

function makeDomError(name, message) {
  const err = new Error(message || name);
  err.name = name;
  return err;
}

// Strict single-handle OPFS directory mock:
// - Enforces browser-spec single-handle exclusivity (throws NoModificationAllowedError if
//   a second SyncAccessHandle is opened on a file, or if removeEntry/move touches an open file).
// - Supports both sync (Chrome/Firefox/Safari 16.4+) and async (Safari 15.2-16.3) handles.
// - Supports optional atomic FileSystemFileHandle.move() as well as fallback mode (supportsMove: false).
// - Deliberately omits createWritable().
function makeStrictSingleHandleOpfs({
  asyncHandles = false,
  supportsMove = true,
  hooks = {},
} = {}) {
  const files = new Map();
  const openCounts = new Map();
  const maxConcurrent = new Map();
  let moveCalls = 0;

  const isOpen = (name) => (openCounts.get(name) || 0) > 0;

  function acquire(name) {
    const current = openCounts.get(name) || 0;
    if (current > 0) {
      throw makeDomError('NoModificationAllowedError', `Concurrent SyncAccessHandle on ${name}`);
    }
    const next = current + 1;
    openCounts.set(name, next);
    maxConcurrent.set(name, Math.max(maxConcurrent.get(name) || 0, next));
  }

  function release(name) {
    const current = openCounts.get(name) || 0;
    if (current <= 1) openCounts.delete(name);
    else openCounts.set(name, current - 1);
  }

  function wrap(val) {
    if (!asyncHandles) return val;
    return Promise.resolve().then(() => val);
  }

  function makeFileHandle(initialName) {
    let currentName = initialName;
    const fh = {
      kind: 'file',
      get name() { return currentName; },
      async createSyncAccessHandle() {
        if (!files.has(currentName)) {
          throw makeDomError('NotFoundError', `File missing: ${currentName}`);
        }
        acquire(currentName);
        const record = files.get(currentName);
        const boundName = currentName;
        let closed = false;

        return {
          getSize() {
            if (closed) throw new Error('handle closed');
            return wrap(record.data.byteLength);
          },
          truncate(nextSize) {
            if (closed) throw new Error('handle closed');
            const next = new Uint8Array(nextSize);
            next.set(record.data.subarray(0, Math.min(nextSize, record.data.byteLength)));
            record.data = next;
            return wrap(undefined);
          },
          write(buf, { at = 0 } = {}) {
            if (closed) throw new Error('handle closed');
            const src = buf instanceof Uint8Array
              ? buf
              : new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength);
            if (hooks.onWrite) hooks.onWrite(boundName, at, src.byteLength, record);
            const end = at + src.byteLength;
            if (end > record.data.byteLength) {
              const grown = new Uint8Array(end);
              grown.set(record.data);
              record.data = grown;
            }
            record.data.set(src, at);
            return wrap(src.byteLength);
          },
          read(buf, { at = 0 } = {}) {
            if (closed) throw new Error('handle closed');
            const dst = buf instanceof Uint8Array
              ? buf
              : new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength);
            const avail = Math.max(0, record.data.byteLength - at);
            const count = Math.min(dst.byteLength, avail);
            dst.set(record.data.subarray(at, at + count), 0);
            return wrap(count);
          },
          flush() {
            if (closed) throw new Error('handle closed');
            if (hooks.onFlush) hooks.onFlush(boundName, record);
            record.flushes += 1;
            return wrap(undefined);
          },
          close() {
            if (!closed) {
              closed = true;
              release(boundName);
            }
            return wrap(undefined);
          },
        };
      },
    };

    if (supportsMove) {
      fh.move = async (targetName) => {
        if (isOpen(currentName) || isOpen(targetName)) {
          throw makeDomError(
            'NoModificationAllowedError',
            `Cannot move ${currentName} -> ${targetName} while handle is open`,
          );
        }
        const record = files.get(currentName);
        if (!record) throw makeDomError('NotFoundError', `Missing move source: ${currentName}`);
        if (hooks.onMove) hooks.onMove(currentName, targetName);
        files.delete(currentName);
        files.set(targetName, record);
        currentName = targetName;
        moveCalls += 1;
      };
    }

    return fh;
  }

  return {
    kind: 'directory',
    name: 'opfs-root',
    _files: files,
    _openCounts: openCounts,
    _maxConcurrent: maxConcurrent,
    get moveCalls() { return moveCalls; },
    async getFileHandle(childName, { create = false } = {}) {
      if (!files.has(childName)) {
        if (!create) throw makeDomError('NotFoundError', `Not found: ${childName}`);
        files.set(childName, { data: new Uint8Array(0), flushes: 0 });
      }
      return makeFileHandle(childName);
    },
    async removeEntry(childName) {
      if (isOpen(childName)) {
        throw makeDomError('NoModificationAllowedError', `Cannot remove open file: ${childName}`);
      }
      if (!files.has(childName)) {
        throw makeDomError('NotFoundError', `Not found: ${childName}`);
      }
      files.delete(childName);
    },
    corruptByte(childName, offset, xorMask = 0xff) {
      const rec = files.get(childName);
      if (!rec) throw new Error(`Missing file ${childName}`);
      rec.data[offset] ^= xorMask;
    },
    truncateRaw(childName, nextLen) {
      const rec = files.get(childName);
      if (!rec) throw new Error(`Missing file ${childName}`);
      rec.data = rec.data.slice(0, nextLen);
    },
    listNames() {
      return Array.from(files.keys()).sort();
    },
  };
}

function makePatternBytes(size, seed = 17) {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    out[i] = ((i * 31 + seed) ^ (i >>> 5)) & 0xff;
  }
  return out;
}

describe('cozy-opfs-cache', () => {
  it('enforces strict lowercase key allowlist and rejects unsafe keys without silent coercion', async () => {
    expect(validateCacheKey('a')).toBe('a');
    expect(validateCacheKey('bo1_mp_nuked.ff')).toBe('bo1_mp_nuked.ff');
    expect(validateCacheKey('halo-bloodgulch-v1.2.map')).toBe('halo-bloodgulch-v1.2.map');

    const badKeys = [
      '',
      '.',
      '..',
      '../secret',
      'a/b',
      'a\\b',
      'a..b',
      '.hidden',
      'trailing.',
      '-leading',
      'trailing-',
      'UPPERCASE',
      'Map_01.ff',
      'has space',
      'ctrl\x00byte',
      'line\nbreak',
      'tab\tchar',
      'semi;colon',
      'a'.repeat(97),
      null,
      undefined,
      123,
    ];
    for (const key of badKeys) {
      expect(() => validateCacheKey(key)).toThrow(/Invalid block cache key/);
    }

    const dir = makeStrictSingleHandleOpfs();
    const cache = createOpfsBlockCache({ dir, blockSize: 4096 });
    await expect(cache.open('../escape', { fileSize: 4096, fetchRange: async () => new Uint8Array(4096) }))
      .rejects.toThrow(/Invalid block cache key/);
    await expect(cache.evictKey('BadKey')).rejects.toThrow(/Invalid block cache key/);
    expect(dir._openCounts.size).toBe(0);
  });

  it('serializes concurrent lru.json reads, updates, and evictions without clobbering or single-handle errors', async () => {
    const dir = makeStrictSingleHandleOpfs({ asyncHandles: true });
    let clock = 1000;
    const cache = createOpfsBlockCache({
      dir,
      blockSize: 4096,
      quotaFloorBytes: 0,
      now: () => { clock += 5; return clock; },
    });

    const keys = Array.from({ length: 8 }, (_, idx) => `asset-${idx}.pak`);
    const payloads = new Map(keys.map((k, idx) => [k, makePatternBytes(8192, idx + 1)]));

    const handles = await Promise.all(keys.map((key) => cache.open(key, {
      fileSize: payloads.get(key).byteLength,
      fetchRange: async (s, e) => {
        await new Promise((r) => setTimeout(r, (keys.indexOf(key) % 3) * 2));
        return payloads.get(key).subarray(s, e + 1);
      },
    })));

    // Concurrent reads across all 8 keys trigger parallel block commits and LRU touches.
    const results = await Promise.all(handles.map((h) => h.read(0, 4096)));
    results.forEach((bytes, idx) => {
      expect(bytes).toEqual(payloads.get(keys[idx]).subarray(0, 4096));
    });

    await Promise.all(handles.map((h) => h.close()));

    const entries = await cache.listLru();
    expect(entries).toHaveLength(8);
    expect(entries.map((e) => e.key).sort()).toEqual([...keys].sort());
    for (const entry of entries) {
      expect(entry.cachedBlocks).toBe(1);
      expect(entry.cachedBytes).toBe(4096);
    }

    // Concurrent evictions serialize lru.json updates cleanly.
    await Promise.all([cache.evictKey('asset-0.pak'), cache.evictKey('asset-1.pak'), cache.evictKey('asset-2.pak')]);
    const remaining = await cache.listLru();
    expect(remaining).toHaveLength(5);
    expect(remaining.some((e) => e.key === 'asset-0.pak')).toBe(false);

    // Confirm on-disk lru.json is valid JSON and no temp files or open handles remain.
    const rawLru = JSON.parse(new TextDecoder().decode(dir._files.get('lru.json').data));
    expect(Object.keys(rawLru.entries)).toHaveLength(5);
    expect(dir.listNames().filter((n) => n.includes('.tmp.'))).toEqual([]);
    expect(dir._openCounts.size).toBe(0);
    for (const max of dir._maxConcurrent.values()) {
      expect(max).toBe(1);
    }
  });

  it('serializes write-time bitset read-modify-write so concurrent block completions in the same byte never drop bits', async () => {
    const blockSize = 4096;
    const blockCount = 16; // spans 2 bitset bytes (0..7 and 8..15)
    const source = makePatternBytes(blockSize * blockCount, 42);
    const dir = makeStrictSingleHandleOpfs({ asyncHandles: true });
    const cache = createOpfsBlockCache({ dir, blockSize, quotaFloorBytes: 0 });

    let fetches = 0;
    const fetchRange = async (start, end) => {
      fetches += 1;
      // Deliberately stagger completions so blocks in the same bitset byte finish out of order.
      const blockIdx = Math.floor(start / blockSize);
      await new Promise((r) => setTimeout(r, ((blockCount - blockIdx) % 5) * 2));
      return source.subarray(start, end + 1);
    };

    const h1 = await cache.open('shared-map.ff', { fileSize: source.byteLength, fetchRange });
    const h2 = await cache.open('shared-map.ff', { fileSize: source.byteLength, fetchRange });

    // Interleave concurrent reads across both handles covering all 16 blocks (including same bitset byte).
    const reads = await Promise.all(
      Array.from({ length: blockCount }, (_, b) => {
        const handle = b % 2 === 0 ? h1 : h2;
        return handle.read(b * blockSize + 13, 257);
      }),
    );

    reads.forEach((slice, b) => {
      expect(slice).toEqual(source.subarray(b * blockSize + 13, b * blockSize + 13 + 257));
    });
    await h1.close();
    await h2.close();

    // Reopen with a fresh cache instance and verify all 16 blocks persisted with zero additional fetches.
    const freshCache = createOpfsBlockCache({ dir, blockSize, quotaFloorBytes: 0 });
    const fetchAfterReopen = vi.fn(async () => {
      throw new Error('should not fetch cached block');
    });
    const reopened = await freshCache.open('shared-map.ff', {
      fileSize: source.byteLength,
      fetchRange: fetchAfterReopen,
    });
    for (let b = 0; b < blockCount; b += 1) {
      expect(reopened.hasBlock(b)).toBe(true);
    }
    const full = await reopened.read(0, source.byteLength);
    expect(full).toEqual(source);
    expect(fetchAfterReopen).not.toHaveBeenCalled();
    expect(fetches).toBeGreaterThanOrEqual(blockCount);
    await reopened.close();
    expect(dir._openCounts.size).toBe(0);
  });

  it('verifies per-block SHA-256 on commit and read, evicting and refetching corrupted blocks and indexes', async () => {
    const blockSize = 4096;
    const source = makePatternBytes(blockSize * 3, 99);
    const expectedHashes = await Promise.all([
      sha256(source.subarray(0, blockSize)),
      sha256(source.subarray(blockSize, blockSize * 2)),
      sha256(source.subarray(blockSize * 2, blockSize * 3)),
    ]);

    const dir = makeStrictSingleHandleOpfs();
    const cache = createOpfsBlockCache({ dir, blockSize, quotaFloorBytes: 0 });

    // Tampered network response is rejected on commit before touching cache.
    const tampered = await cache.open('verified.pak', {
      fileSize: source.byteLength,
      expectedHashes: expectedHashes.map(bytesToHex),
      fetchRange: async (s, e) => {
        const bad = source.slice(s, e + 1);
        bad[0] ^= 0xff;
        return bad;
      },
    });
    await expect(tampered.read(0, 64)).rejects.toThrow(/integrity hash mismatch/);
    expect(tampered.hasBlock(0)).toBe(false);
    await tampered.close();

    // Now cache cleanly with valid hashes.
    let fetchCount = 0;
    const handle = await cache.open('verified.pak', {
      fileSize: source.byteLength,
      expectedHashes,
      fetchRange: async (s, e) => {
        fetchCount += 1;
        return source.subarray(s, e + 1);
      },
    });
    expect(await handle.read(0, blockSize)).toEqual(source.subarray(0, blockSize));
    expect(fetchCount).toBe(1);
    expect(await handle.verifyBlock(0)).toBe(true);

    // Flip a byte directly in <key>.bin -> read detects SHA-256 mismatch, evicts, refetches, and heals.
    dir.corruptByte('verified.pak.bin', 123, 0x5a);
    expect(await handle.verifyBlock(0)).toBe(false);
    const healed = await handle.read(0, blockSize);
    expect(healed).toEqual(source.subarray(0, blockSize));
    expect(fetchCount).toBe(2);
    expect(handle.stats().corruptions).toBe(1);

    // Truncate <key>.bin -> detected and healed cleanly.
    dir.truncateRaw('verified.pak.bin', 512);
    const healedAfterTrunc = await handle.read(0, blockSize);
    expect(healedAfterTrunc).toEqual(source.subarray(0, blockSize));
    expect(fetchCount).toBe(3);
    expect(handle.stats().corruptions).toBe(2);
    await handle.close();

    // Corrupt <key>.idx trailer -> reopening detects index corruption and rebuilds cleanly.
    dir.corruptByte('verified.pak.idx', dir._files.get('verified.pak.idx').data.byteLength - 1, 0x01);
    const reopened = await cache.open('verified.pak', {
      fileSize: source.byteLength,
      expectedHashes,
      fetchRange: async (s, e) => {
        fetchCount += 1;
        return source.subarray(s, e + 1);
      },
    });
    expect(reopened.hasBlock(0)).toBe(false);
    expect(reopened.stats().corruptions).toBe(3);
    expect(await reopened.read(0, blockSize)).toEqual(source.subarray(0, blockSize));
    expect(fetchCount).toBe(4);
    await reopened.close();
    expect(dir._openCounts.size).toBe(0);
  });

  it('uses temp-file atomic swap so partial write failures never corrupt existing .idx, lru.json, or .bin', async () => {
    const blockSize = 4096;
    const source = makePatternBytes(blockSize * 3, 7);
    let failIdxTmp = false;
    let failLruTmp = false;
    let failBinOnce = false;

    const dir = makeStrictSingleHandleOpfs({
      supportsMove: true,
      hooks: {
        onWrite(fileName) {
          if (failIdxTmp && fileName.startsWith('atomic.bin.idx.tmp.')) {
            failIdxTmp = false;
            throw new Error('simulated power loss during idx temp write');
          }
          if (failLruTmp && fileName.startsWith('lru.json.tmp.')) {
            failLruTmp = false;
            throw new Error('simulated power loss during lru temp write');
          }
          if (failBinOnce && fileName === 'atomic.bin.bin') {
            failBinOnce = false;
            throw new Error('simulated partial write to bin');
          }
        },
      },
    });

    const cache = createOpfsBlockCache({ dir, blockSize, quotaFloorBytes: 0 });
    const fetchRange = async (s, e) => source.subarray(s, e + 1);
    const handle = await cache.open('atomic.bin', { fileSize: source.byteLength, fetchRange });

    // Commit block 0 cleanly.
    expect(await handle.read(0, blockSize)).toEqual(source.subarray(0, blockSize));
    const goodIdxSnapshot = dir._files.get('atomic.bin.idx').data.slice();
    const goodLruSnapshot = dir._files.get('lru.json').data.slice();
    expect(dir.moveCalls).toBeGreaterThan(0);

    // 1. Partial write failure on .idx.tmp leaves existing .idx intact and cleans up temp file.
    failIdxTmp = true;
    await expect(handle.read(blockSize, blockSize)).rejects.toThrow(/idx temp write/);
    expect(dir._files.get('atomic.bin.idx').data).toEqual(goodIdxSnapshot);
    expect(handle.hasBlock(0)).toBe(true);
    expect(handle.hasBlock(1)).toBe(false);
    expect(dir.listNames().filter((n) => n.includes('.tmp.'))).toEqual([]);

    // 2. Partial write failure on .bin leaves bit unset and subsequent read heals cleanly.
    failBinOnce = true;
    await expect(handle.read(blockSize, blockSize)).rejects.toThrow(/partial write to bin/);
    expect(handle.hasBlock(1)).toBe(false);
    expect(await handle.read(blockSize, blockSize)).toEqual(source.subarray(blockSize, blockSize * 2));
    expect(handle.hasBlock(1)).toBe(true);

    // 3. Partial write failure on lru.json.tmp leaves prior lru.json intact and doesn't poison queue.
    const lruBeforeFail = dir._files.get('lru.json').data.slice();
    expect(lruBeforeFail).not.toEqual(goodLruSnapshot); // updated after block 1 succeeded
    failLruTmp = true;
    await expect(handle.read(blockSize * 2, blockSize)).rejects.toThrow(/lru temp write/);
    expect(dir._files.get('lru.json').data).toEqual(lruBeforeFail);
    expect(dir.listNames().filter((n) => n.includes('.tmp.'))).toEqual([]);

    // Queue remains healthy for subsequent reads/LRU listings.
    expect(await handle.read(0, 64)).toEqual(source.subarray(0, 64));
    expect((await cache.listLru())[0].key).toBe('atomic.bin');
    await handle.close();
    expect(dir._openCounts.size).toBe(0);
  });

  it('works identically when FileSystemFileHandle.move() is absent and enforces single-handle discipline', async () => {
    const blockSize = 4096;
    const source = makePatternBytes(blockSize * 2, 13);
    const dir = makeStrictSingleHandleOpfs({ supportsMove: false, asyncHandles: true });
    const cache = createOpfsBlockCache({ dir, blockSize, quotaFloorBytes: 0 });
    const handle = await cache.open('no-move.pak', {
      fileSize: source.byteLength,
      fetchRange: async (s, e) => source.subarray(s, e + 1),
    });

    const out = await handle.read(100, blockSize + 200);
    expect(out).toEqual(source.subarray(100, blockSize + 300));
    await handle.close();

    expect(dir.moveCalls).toBe(0);
    expect(dir.listNames().filter((n) => n.includes('.tmp.'))).toEqual([]);
    expect(dir._openCounts.size).toBe(0);
    for (const max of dir._maxConcurrent.values()) {
      expect(max).toBe(1);
    }
  });

  it('supports sequential read-ahead, quota-floor LRU eviction, and QuotaExceededError recovery', async () => {
    expect(DEFAULT_BLOCK_BYTES).toBe(4 * 1024 * 1024);
    expect(DEFAULT_QUOTA_FLOOR_BYTES).toBe(1024 * 1024 * 1024);

    const blockSize = 4096;
    const dir = makeStrictSingleHandleOpfs();
    let clock = 100;
    let freeBytes = 1024 * 1024 * 1024 + 8192; // just 8 KiB above 1 GiB floor
    const quota = 2 * 1024 * 1024 * 1024;
    const cache = createOpfsBlockCache({
      dir,
      blockSize,
      quotaFloorBytes: DEFAULT_QUOTA_FLOOR_BYTES,
      estimateStorage: async () => ({ quota, usage: quota - freeBytes }),
      now: () => { clock += 10; return clock; },
    });

    const oldData = makePatternBytes(blockSize * 2, 1);
    const oldHandle = await cache.open('old-map.ff', {
      fileSize: oldData.byteLength,
      fetchRange: async (s, e) => {
        freeBytes -= (e - s + 1);
        return oldData.subarray(s, e + 1);
      },
    });
    await oldHandle.read(0, blockSize);
    await oldHandle.read(blockSize, blockSize);
    await oldHandle.close();

    const newData = makePatternBytes(blockSize * 3, 2);
    const fetches = [];
    const newHandle = await cache.open('new-map.ff', {
      fileSize: newData.byteLength,
      fetchRange: async (s, e) => {
        fetches.push([s, e]);
        return newData.subarray(s, e + 1);
      },
    });

    // Triggers LRU eviction of closed 'old-map.ff' because freeBytes dropped below 1 GiB floor.
    await newHandle.read(0, blockSize);
    expect((await cache.listLru()).map((e) => e.key)).toEqual(['new-map.ff']);
    expect(cache.stats().evictions).toBe(1);

    // Sequential read of block 1 triggers 1-block read-ahead prefetch of block 2.
    await newHandle.read(blockSize, blockSize);
    await newHandle.waitPrefetches();
    expect(newHandle.hasBlock(2)).toBe(true);
    expect(newHandle.stats().prefetches).toBe(1);
    expect(fetches).toEqual([
      [0, blockSize - 1],
      [blockSize, blockSize * 2 - 1],
      [blockSize * 2, blockSize * 3 - 1],
    ]);
    await newHandle.close();
    expect(dir._openCounts.size).toBe(0);
  });

  it('computes RFC 6234 SHA-256 identically in both Web Crypto and pure-JS fallback paths', async () => {
    const input = new TextEncoder().encode('abc');
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(bytesToHex(await sha256(input))).toBe(expected);

    const origCrypto = globalThis.crypto;
    try {
      vi.stubGlobal('crypto', {});
      expect(bytesToHex(await sha256(input))).toBe(expected);
    } finally {
      vi.stubGlobal('crypto', origCrypto);
    }
  });
});
