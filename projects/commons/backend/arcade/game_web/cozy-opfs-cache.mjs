// Hardened 4 MiB sparse OPFS block cache for Cozy Arcade large assets.
// Layout inside an OPFS directory:
//   - <key>.bin : sparse raw byte backing store (written via short-lived SyncAccessHandle)
//   - <key>.idx : version-2 binary index ('CBIX') containing header, block bitset,
//                 per-block SHA-256 digests, and a trailing SHA-256 index digest
//   - lru.json  : serialized LRU index enforcing a free-quota floor and optional maxBytes cap
//
// Guarantees:
//   1. All lru.json reads/mutations/evictions/writes serialize through a dedicated async queue.
//   2. Block bitset + hash read-modify-write happens inside a per-key serialized critical section,
//      re-reading on-disk index state so concurrent block completions never drop bits.
//   3. Strict lowercase allowlist key validation rejects traversal/control/invalid chars, and
//      SHA-256 integrity verification on commit and read evicts and refetches corrupted blocks.
//   4. Metadata files commit via temp-file write -> flush -> close -> atomic swap, and every
//      FileSystemSyncAccessHandle is strictly short-lived and single-handle per file.

export const DEFAULT_BLOCK_BYTES = 4 * 1024 * 1024;
export const DEFAULT_QUOTA_FLOOR_BYTES = 1024 * 1024 * 1024;
export const IDX_MAGIC = 0x43424958; // 'CBIX'
export const IDX_VERSION = 2;
export const IDX_HEADER_BYTES = 24;
export const HASH_BYTES = 32;

const STRICT_KEY_RE = /^(?:[a-z0-9](?:[a-z0-9_-]|\.(?!\.)){0,94}[a-z0-9]|[a-z0-9])$/;
const LRU_FILE = 'lru.json';
const TEXT_ENC = new TextEncoder();
const TEXT_DEC = new TextDecoder();

// Pure-JS SHA-256 constants used only when Web Crypto crypto.subtle is unavailable.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(data) {
  const len = data.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) & ~63);
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25))
        ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14))
        ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15))
        ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13))
        ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(HASH_BYTES);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export async function sha256(bytes) {
  const view = bytes instanceof Uint8Array
    ? bytes
    : new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const isShared = typeof SharedArrayBuffer === 'function' && view.buffer instanceof SharedArrayBuffer;
    const input = isShared ? view.slice() : view;
    const digest = await subtle.digest('SHA-256', input);
    return new Uint8Array(digest);
  }
  return sha256Fallback(view);
}

export function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length !== HASH_BYTES * 2 || !/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error('Expected a 64-character hexadecimal SHA-256 digest');
  }
  const out = new Uint8Array(HASH_BYTES);
  for (let i = 0; i < HASH_BYTES; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function hashesEqual(a, b) {
  if (!a || !b || a.byteLength !== HASH_BYTES || b.byteLength !== HASH_BYTES) return false;
  let diff = 0;
  for (let i = 0; i < HASH_BYTES; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function normalizeExpectedHash(value) {
  if (value == null) return null;
  if (typeof value === 'string') return hexToBytes(value);
  if (value instanceof Uint8Array && value.byteLength === HASH_BYTES) return value;
  throw new Error('Expected SHA-256 digest as a 64-char hex string or 32-byte Uint8Array');
}

export function validateCacheKey(rawKey) {
  if (typeof rawKey !== 'string' || !STRICT_KEY_RE.test(rawKey)) {
    throw new Error(`Invalid block cache key: ${String(rawKey)}`);
  }
  return rawKey;
}

export function hasBlockBit(bitset, blockIndex) {
  const byteIdx = blockIndex >>> 3;
  if (byteIdx < 0 || byteIdx >= bitset.length) return false;
  return (bitset[byteIdx] & (1 << (blockIndex & 7))) !== 0;
}

export function setBlockBit(bitset, blockIndex) {
  const byteIdx = blockIndex >>> 3;
  if (byteIdx < 0 || byteIdx >= bitset.length) return;
  bitset[byteIdx] |= 1 << (blockIndex & 7);
}

export function clearBlockBit(bitset, blockIndex) {
  const byteIdx = blockIndex >>> 3;
  if (byteIdx < 0 || byteIdx >= bitset.length) return;
  bitset[byteIdx] &= ~(1 << (blockIndex & 7));
}

export function countBlockBits(bitset, blockCount) {
  let count = 0;
  for (let i = 0; i < blockCount; i += 1) {
    if (hasBlockBit(bitset, i)) count += 1;
  }
  return count;
}

function createQueue() {
  let tail = Promise.resolve();
  return function enqueue(fn) {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

async function encodeIndex(blockSize, blockCount, fileSize, bitset, blockHashes) {
  const bodyLen = IDX_HEADER_BYTES + bitset.byteLength + blockHashes.byteLength;
  const buf = new Uint8Array(bodyLen + HASH_BYTES);
  const view = new DataView(buf.buffer);
  view.setUint32(0, IDX_MAGIC, true);
  view.setUint32(4, IDX_VERSION, true);
  view.setUint32(8, blockSize, true);
  view.setUint32(12, blockCount, true);
  view.setFloat64(16, fileSize, true);
  buf.set(bitset, IDX_HEADER_BYTES);
  buf.set(blockHashes, IDX_HEADER_BYTES + bitset.byteLength);
  const trailer = await sha256(buf.subarray(0, bodyLen));
  buf.set(trailer, bodyLen);
  return buf;
}

async function decodeIndex(bytes, expectedBlockSize, expectedBlockCount, expectedFileSize) {
  const bitsetBytes = Math.ceil(expectedBlockCount / 8);
  const hashesBytes = expectedBlockCount * HASH_BYTES;
  const bodyLen = IDX_HEADER_BYTES + bitsetBytes + hashesBytes;
  const expectedTotal = bodyLen + HASH_BYTES;
  if (!bytes || bytes.byteLength !== expectedTotal) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== IDX_MAGIC) return null;
  if (view.getUint32(4, true) !== IDX_VERSION) return null;
  if (view.getUint32(8, true) !== expectedBlockSize) return null;
  if (view.getUint32(12, true) !== expectedBlockCount) return null;
  if (view.getFloat64(16, true) !== expectedFileSize) return null;

  const expectedTrailer = await sha256(bytes.subarray(0, bodyLen));
  const storedTrailer = bytes.subarray(bodyLen, expectedTotal);
  if (!hashesEqual(expectedTrailer, storedTrailer)) return null;

  return {
    bitset: bytes.slice(IDX_HEADER_BYTES, IDX_HEADER_BYTES + bitsetBytes),
    blockHashes: bytes.slice(IDX_HEADER_BYTES + bitsetBytes, bodyLen),
  };
}

async function readRangeHandle(handle, start, length) {
  const size = await handle.getSize();
  const avail = Math.max(0, Math.min(length, size - start));
  if (avail <= 0) return new Uint8Array(0);
  const out = new Uint8Array(avail);
  let pos = 0;
  while (pos < avail) {
    const n = await handle.read(out.subarray(pos), { at: start + pos });
    if (!Number.isFinite(n) || n <= 0) break;
    pos += n;
  }
  return pos === avail ? out : out.subarray(0, pos);
}

async function readAllHandle(handle) {
  const size = await handle.getSize();
  if (size <= 0) return new Uint8Array(0);
  return readRangeHandle(handle, 0, size);
}

async function writeAllHandle(handle, bytes, at = 0, truncate = false) {
  if (truncate) await handle.truncate(0);
  let pos = 0;
  while (pos < bytes.byteLength) {
    const n = await handle.write(bytes.subarray(pos), { at: at + pos });
    if (!Number.isFinite(n) || n <= 0) throw new Error('OPFS SyncAccessHandle write returned 0 bytes');
    pos += n;
  }
}

async function safeClose(handle) {
  if (!handle) return;
  try {
    await handle.close();
  } catch { /* ignore */ }
}

async function safeRemove(dir, name) {
  try {
    await dir.removeEntry(name);
  } catch { /* ignore NotFoundError */ }
}

function isQuotaError(err) {
  return err?.name === 'QuotaExceededError';
}

export function createOpfsBlockCache({
  dir,
  blockSize = DEFAULT_BLOCK_BYTES,
  quotaFloorBytes = DEFAULT_QUOTA_FLOOR_BYTES,
  maxBytes = Infinity,
  estimateStorage = () => globalThis.navigator?.storage?.estimate?.() ?? Promise.resolve(null),
  now = () => Date.now(),
} = {}) {
  if (!dir || typeof dir.getFileHandle !== 'function') {
    throw new Error('createOpfsBlockCache requires an OPFS FileSystemDirectoryHandle');
  }
  const safeBlockSize = Math.max(4096, Math.floor(blockSize));
  const safeQuotaFloor = Math.max(0, Math.floor(quotaFloorBytes));
  const safeMaxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : Infinity;

  const lruQueue = createQueue();
  const keyQueues = new Map();
  const openSessions = new Map();
  const counters = { hits: 0, misses: 0, prefetches: 0, evictions: 0, corruptions: 0 };

  let lruLoaded = false;
  let lru = { version: 1, entries: {} };
  let tmpSeq = 0;

  function enqueueKey(key, fn) {
    let queue = keyQueues.get(key);
    if (!queue) {
      queue = createQueue();
      keyQueues.set(key, queue);
    }
    return queue(fn);
  }

  async function readFileBytes(name) {
    let handle = null;
    try {
      const fh = await dir.getFileHandle(name, { create: false });
      handle = await fh.createSyncAccessHandle();
      return await readAllHandle(handle);
    } catch (err) {
      if (err?.name === 'NotFoundError') return null;
      throw err;
    } finally {
      await safeClose(handle);
    }
  }

  async function atomicWriteFile(targetName, bytes) {
    tmpSeq += 1;
    const tmpName = `${targetName}.tmp.${tmpSeq}`;
    let tmpHandle = null;
    let moved = false;
    try {
      const tmpFh = await dir.getFileHandle(tmpName, { create: true });
      tmpHandle = await tmpFh.createSyncAccessHandle();
      await writeAllHandle(tmpHandle, bytes, 0, true);
      await tmpHandle.flush();
      await tmpHandle.close();
      tmpHandle = null;

      if (typeof tmpFh.move === 'function') {
        await tmpFh.move(targetName);
        moved = true;
      } else {
        let dstHandle = null;
        try {
          const dstFh = await dir.getFileHandle(targetName, { create: true });
          dstHandle = await dstFh.createSyncAccessHandle();
          await writeAllHandle(dstHandle, bytes, 0, true);
          await dstHandle.flush();
        } finally {
          await safeClose(dstHandle);
        }
      }
    } finally {
      await safeClose(tmpHandle);
      if (!moved) {
        await safeRemove(dir, tmpName);
      }
    }
  }

  async function loadLruLocked() {
    if (lruLoaded) return lru;
    try {
      const raw = await readFileBytes(LRU_FILE);
      if (raw && raw.byteLength > 0) {
        const parsed = JSON.parse(TEXT_DEC.decode(raw));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          lru = { version: 1, entries: { ...parsed.entries } };
        }
      }
    } catch {
      lru = { version: 1, entries: {} };
    }
    lruLoaded = true;
    return lru;
  }

  async function saveLruLocked(nextLru) {
    const encoded = TEXT_ENC.encode(JSON.stringify(nextLru));
    await atomicWriteFile(LRU_FILE, encoded);
    lru = nextLru;
  }

  function trackedBytesLocked() {
    let total = 0;
    for (const entry of Object.values(lru.entries)) {
      total += Number(entry.cachedBytes) || 0;
    }
    return total;
  }

  function upsertLruEntry(entry) {
    return lruQueue(async () => {
      await loadLruLocked();
      const nextLru = {
        version: 1,
        entries: { ...lru.entries, [entry.key]: { ...entry } },
      };
      await saveLruLocked(nextLru);
    });
  }

  function touchLruEntry(key) {
    return lruQueue(async () => {
      await loadLruLocked();
      if (!lru.entries[key]) return;
      const nextLru = {
        version: 1,
        entries: { ...lru.entries, [key]: { ...lru.entries[key], lastUsedAt: now() } },
      };
      await saveLruLocked(nextLru);
    });
  }

  async function evictKey(rawKey, { force = false } = {}) {
    const key = validateCacheKey(rawKey);
    if (!force && (openSessions.get(key) || 0) > 0) {
      throw new Error(`Cannot evict active block cache key: ${key}`);
    }
    await enqueueKey(key, async () => {
      await safeRemove(dir, `${key}.bin`);
      await safeRemove(dir, `${key}.idx`);
    });
    return lruQueue(async () => {
      await loadLruLocked();
      const removed = lru.entries[key];
      const nextEntries = { ...lru.entries };
      delete nextEntries[key];
      await saveLruLocked({ version: 1, entries: nextEntries });
      counters.evictions += 1;
      return Number(removed?.cachedBytes) || 0;
    });
  }

  async function ensureSpace(neededBytes, activeKey) {
    let estimate = null;
    try {
      estimate = await estimateStorage();
    } catch {
      estimate = null;
    }

    let simulatedFree = (estimate && Number.isFinite(estimate.quota) && Number.isFinite(estimate.usage))
      ? Math.max(0, estimate.quota - estimate.usage)
      : Infinity;

    while (true) {
      const candidateKey = await lruQueue(async () => {
        await loadLruLocked();
        const belowFloor = Number.isFinite(simulatedFree) && (simulatedFree - neededBytes) < safeQuotaFloor;
        const overMax = Number.isFinite(safeMaxBytes) && (trackedBytesLocked() + neededBytes) > safeMaxBytes;
        if (!belowFloor && !overMax) return null;

        const candidates = Object.values(lru.entries)
          .filter((entry) => entry.key !== activeKey && (openSessions.get(entry.key) || 0) === 0)
          .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
        return candidates.length > 0 ? candidates[0].key : null;
      });
      if (!candidateKey) break;
      const freed = await evictKey(candidateKey);
      if (Number.isFinite(simulatedFree)) simulatedFree += freed;
    }
  }

  async function open(rawKey, { fileSize, fetchRange, expectedBlockHash = null, expectedHashes = null } = {}) {
    const key = validateCacheKey(rawKey);
    const totalSize = Math.max(0, Math.floor(Number(fileSize) || 0));
    if (typeof fetchRange !== 'function') {
      throw new Error('Block cache open() requires a fetchRange(start, end) function');
    }

    const blockCount = totalSize === 0 ? 0 : Math.ceil(totalSize / safeBlockSize);
    const bitsetBytes = Math.ceil(blockCount / 8);
    const blockByteLength = (blockIndex) => {
      const start = blockIndex * safeBlockSize;
      return Math.max(0, Math.min(safeBlockSize, totalSize - start));
    };

    function expectedHashFor(blockIndex) {
      if (typeof expectedBlockHash === 'function') {
        return normalizeExpectedHash(expectedBlockHash(blockIndex));
      }
      if (expectedHashes) {
        const val = expectedHashes instanceof Map ? expectedHashes.get(blockIndex) : expectedHashes[blockIndex];
        return normalizeExpectedHash(val);
      }
      return null;
    }

    function computeStats(currentBitset) {
      let blocks = 0;
      let bytes = 0;
      for (let i = 0; i < blockCount; i += 1) {
        if (hasBlockBit(currentBitset, i)) {
          blocks += 1;
          bytes += blockByteLength(i);
        }
      }
      return { blocks, bytes };
    }

    let bitset = new Uint8Array(bitsetBytes);
    let blockHashes = new Uint8Array(blockCount * HASH_BYTES);

    async function loadOrResetIndexLocked() {
      const rawIdx = await readFileBytes(`${key}.idx`);
      if (rawIdx !== null) {
        const decoded = await decodeIndex(rawIdx, safeBlockSize, blockCount, totalSize);
        if (decoded) {
          return decoded;
        }
        if (rawIdx.byteLength > 0) {
          counters.corruptions += 1;
        }
      }
      const freshBitset = new Uint8Array(bitsetBytes);
      const freshHashes = new Uint8Array(blockCount * HASH_BYTES);
      let binHandle = null;
      try {
        const binFh = await dir.getFileHandle(`${key}.bin`, { create: true });
        binHandle = await binFh.createSyncAccessHandle();
        await binHandle.truncate(0);
        await binHandle.flush();
      } finally {
        await safeClose(binHandle);
      }
      const encoded = await encodeIndex(safeBlockSize, blockCount, totalSize, freshBitset, freshHashes);
      await atomicWriteFile(`${key}.idx`, encoded);
      return { bitset: freshBitset, blockHashes: freshHashes };
    }

    async function syncFromDiskLocked() {
      const loaded = await loadOrResetIndexLocked();
      bitset = loaded.bitset;
      blockHashes = loaded.blockHashes;
      return computeStats(bitset);
    }

    openSessions.set(key, (openSessions.get(key) || 0) + 1);
    let cachedBlocks = 0;
    let cachedBytes = 0;
    try {
      const initStats = await enqueueKey(key, async () => {
        const loaded = await syncFromDiskLocked();
        // Ensure backing file exists without keeping any handle open.
        const binFh = await dir.getFileHandle(`${key}.bin`, { create: true });
        let h = null;
        try {
          h = await binFh.createSyncAccessHandle();
        } finally {
          await safeClose(h);
        }
        return loaded;
      });
      cachedBlocks = initStats.blocks;
      cachedBytes = initStats.bytes;
      await upsertLruEntry({
        key,
        fileSize: totalSize,
        blockSize: safeBlockSize,
        cachedBlocks,
        cachedBytes,
        lastUsedAt: now(),
      });
    } catch (err) {
      const remaining = (openSessions.get(key) || 1) - 1;
      if (remaining <= 0) openSessions.delete(key);
      else openSessions.set(key, remaining);
      throw err;
    }

    const inFlight = new Map();
    let closed = false;
    let lastReadBlock = -1;
    let lastEndOffset = -1;

    async function invalidateBlock(blockIndex) {
      const updated = await enqueueKey(key, async () => {
        await syncFromDiskLocked();
        const nextBitset = bitset.slice();
        const nextHashes = blockHashes.slice();
        clearBlockBit(nextBitset, blockIndex);
        nextHashes.fill(0, blockIndex * HASH_BYTES, (blockIndex + 1) * HASH_BYTES);
        const encoded = await encodeIndex(safeBlockSize, blockCount, totalSize, nextBitset, nextHashes);
        await atomicWriteFile(`${key}.idx`, encoded);
        bitset = nextBitset;
        blockHashes = nextHashes;
        return computeStats(bitset);
      });
      cachedBlocks = updated.blocks;
      cachedBytes = updated.bytes;
      await upsertLruEntry({
        key,
        fileSize: totalSize,
        blockSize: safeBlockSize,
        cachedBlocks,
        cachedBytes,
        lastUsedAt: now(),
      });
    }

    async function commitBlockBytes(blockIndex, bytes, digest) {
      const start = blockIndex * safeBlockSize;
      const runCommit = () => enqueueKey(key, async () => {
        if (closed) return null;
        // Re-read authoritative on-disk index inside the serialized critical section
        // so concurrent block completions in the same bitset byte never clobber each other.
        await syncFromDiskLocked();

        if (hasBlockBit(bitset, blockIndex)) {
          const existingHash = blockHashes.subarray(blockIndex * HASH_BYTES, (blockIndex + 1) * HASH_BYTES);
          if (hashesEqual(existingHash, digest)) {
            return { committed: false, ...computeStats(bitset) };
          }
          // Clear stale bit atomically before overwriting the block region.
          const clearedBitset = bitset.slice();
          const clearedHashes = blockHashes.slice();
          clearBlockBit(clearedBitset, blockIndex);
          clearedHashes.fill(0, blockIndex * HASH_BYTES, (blockIndex + 1) * HASH_BYTES);
          const clearedIdx = await encodeIndex(safeBlockSize, blockCount, totalSize, clearedBitset, clearedHashes);
          await atomicWriteFile(`${key}.idx`, clearedIdx);
          bitset = clearedBitset;
          blockHashes = clearedHashes;
        }

        // Crash-safe ordering: write and flush payload to <key>.bin, close single handle,
        // then commit updated bitset + block SHA-256 to <key>.idx via temp-file atomic swap.
        let binHandle = null;
        try {
          const binFh = await dir.getFileHandle(`${key}.bin`, { create: true });
          binHandle = await binFh.createSyncAccessHandle();
          await writeAllHandle(binHandle, bytes, start, false);
          await binHandle.flush();
        } finally {
          await safeClose(binHandle);
        }

        const nextBitset = bitset.slice();
        const nextHashes = blockHashes.slice();
        setBlockBit(nextBitset, blockIndex);
        nextHashes.set(digest, blockIndex * HASH_BYTES);
        const nextIdx = await encodeIndex(safeBlockSize, blockCount, totalSize, nextBitset, nextHashes);
        await atomicWriteFile(`${key}.idx`, nextIdx);
        bitset = nextBitset;
        blockHashes = nextHashes;
        return { committed: true, ...computeStats(bitset) };
      });

      try {
        return await runCommit();
      } catch (err) {
        if (isQuotaError(err)) {
          await ensureSpace(bytes.byteLength + safeQuotaFloor, key);
          return await runCommit();
        }
        throw err;
      }
    }

    async function populateBlock(blockIndex, isPrefetch = false, { force = false } = {}) {
      if (closed) throw new Error('Block cache handle is closed');
      if (!force && hasBlockBit(bitset, blockIndex)) return;
      const existing = inFlight.get(blockIndex);
      if (existing) return existing;

      const task = (async () => {
        const start = blockIndex * safeBlockSize;
        const expectedLen = blockByteLength(blockIndex);
        const end = start + expectedLen - 1;
        await ensureSpace(expectedLen, key);

        const fetched = await fetchRange(start, end);
        const bytes = fetched instanceof Uint8Array ? fetched : new Uint8Array(fetched);
        if (bytes.byteLength !== expectedLen) {
          throw new Error(`Block ${blockIndex} range size mismatch: got ${bytes.byteLength}, expected ${expectedLen}`);
        }
        const digest = await sha256(bytes);
        const expectedDigest = expectedHashFor(blockIndex);
        if (expectedDigest && !hashesEqual(digest, expectedDigest)) {
          throw new Error(`Block ${blockIndex} integrity hash mismatch on commit`);
        }
        if (closed) return;

        const res = await commitBlockBytes(blockIndex, bytes, digest);
        if (!res) return;
        cachedBlocks = res.blocks;
        cachedBytes = res.bytes;
        if (res.committed && isPrefetch) counters.prefetches += 1;
        await upsertLruEntry({
          key,
          fileSize: totalSize,
          blockSize: safeBlockSize,
          cachedBlocks,
          cachedBytes,
          lastUsedAt: now(),
        });
      })();

      inFlight.set(blockIndex, task);
      try {
        await task;
      } finally {
        inFlight.delete(blockIndex);
      }
    }

    async function readVerifiedBlock(blockIndex) {
      const start = blockIndex * safeBlockSize;
      const expectedLen = blockByteLength(blockIndex);
      const readResult = await enqueueKey(key, async () => {
        if (closed) throw new Error('Block cache handle is closed');
        await syncFromDiskLocked();
        if (!hasBlockBit(bitset, blockIndex)) {
          return { present: false, bytes: null, storedHash: null };
        }
        let binHandle = null;
        try {
          const binFh = await dir.getFileHandle(`${key}.bin`, { create: false });
          binHandle = await binFh.createSyncAccessHandle();
          const blockBytes = await readRangeHandle(binHandle, start, expectedLen);
          const storedHash = blockHashes.slice(blockIndex * HASH_BYTES, (blockIndex + 1) * HASH_BYTES);
          return { present: true, bytes: blockBytes, storedHash };
        } catch (err) {
          if (err?.name === 'NotFoundError') {
            return { present: true, bytes: new Uint8Array(0), storedHash: new Uint8Array(HASH_BYTES) };
          }
          throw err;
        } finally {
          await safeClose(binHandle);
        }
      });

      if (!readResult.present) return { status: 'missing', bytes: null };
      if (readResult.bytes.byteLength !== expectedLen) {
        return { status: 'corrupt', bytes: null };
      }
      const actualHash = await sha256(readResult.bytes);
      const expectedDigest = expectedHashFor(blockIndex);
      const matchesStored = hashesEqual(actualHash, readResult.storedHash);
      const matchesExpected = !expectedDigest || hashesEqual(actualHash, expectedDigest);
      if (!matchesStored || !matchesExpected) {
        return { status: 'corrupt', bytes: null };
      }
      return { status: 'ok', bytes: readResult.bytes };
    }

    async function verifyBlock(blockIndex) {
      if (closed) throw new Error('Block cache handle is closed');
      if (blockIndex < 0 || blockIndex >= blockCount) return false;
      const res = await readVerifiedBlock(blockIndex);
      return res.status === 'ok';
    }

    function maybeReadAhead(firstBlock, lastBlock, offset, endExclusive) {
      const nextBlock = lastBlock + 1;
      if (nextBlock >= blockCount) return;
      if (hasBlockBit(bitset, nextBlock) || inFlight.has(nextBlock)) return;
      const sequentialBlockStep = lastReadBlock >= 0 && firstBlock === lastReadBlock + 1;
      const sequentialHalfway = lastEndOffset > 0
        && offset === lastEndOffset
        && endExclusive >= (lastBlock * safeBlockSize + (safeBlockSize >>> 1));
      if (sequentialBlockStep || sequentialHalfway) {
        populateBlock(nextBlock, true).catch(() => {});
      }
    }

    async function read(offset, length) {
      if (closed) throw new Error('Block cache handle is closed');
      const start = Math.max(0, Math.floor(Number(offset) || 0));
      const want = Math.max(0, Math.min(totalSize - start, Math.floor(Number(length) || 0)));
      if (want === 0) return new Uint8Array(0);

      const endExclusive = start + want;
      const firstBlock = Math.floor(start / safeBlockSize);
      const lastBlock = Math.floor((endExclusive - 1) / safeBlockSize);
      const out = new Uint8Array(want);

      for (let b = firstBlock; b <= lastBlock; b += 1) {
        let verified = await readVerifiedBlock(b);
        if (verified.status === 'ok') {
          counters.hits += 1;
        } else {
          if (verified.status === 'corrupt') {
            counters.corruptions += 1;
            await invalidateBlock(b);
          }
          counters.misses += 1;
          await populateBlock(b, false, { force: true });
          verified = await readVerifiedBlock(b);
          if (verified.status !== 'ok') {
            counters.corruptions += 1;
            await invalidateBlock(b);
            throw new Error(`Block ${b} failed integrity verification after refetch`);
          }
        }

        const blockStart = b * safeBlockSize;
        const copyStart = Math.max(start, blockStart);
        const copyEnd = Math.min(endExclusive, blockStart + verified.bytes.byteLength);
        const srcOffset = copyStart - blockStart;
        const dstOffset = copyStart - start;
        out.set(verified.bytes.subarray(srcOffset, srcOffset + (copyEnd - copyStart)), dstOffset);
      }

      maybeReadAhead(firstBlock, lastBlock, start, endExclusive);
      lastReadBlock = lastBlock;
      lastEndOffset = endExclusive;
      await touchLruEntry(key);
      return out;
    }

    async function waitPrefetches() {
      if (inFlight.size === 0) return;
      await Promise.allSettled(Array.from(inFlight.values()));
    }

    async function close() {
      if (closed) return;
      closed = true;
      await waitPrefetches();
      const remaining = (openSessions.get(key) || 1) - 1;
      if (remaining <= 0) openSessions.delete(key);
      else openSessions.set(key, remaining);
    }

    return {
      key,
      fileSize: totalSize,
      blockSize: safeBlockSize,
      blockCount,
      read,
      hasBlock: (blockIndex) => hasBlockBit(bitset, blockIndex),
      verifyBlock,
      waitPrefetches,
      close,
      stats() {
        return {
          ...counters,
          cachedBlocks,
          cachedBytes,
          totalBlocks: blockCount,
        };
      },
    };
  }

  async function listLru() {
    return lruQueue(async () => {
      await loadLruLocked();
      return Object.values(lru.entries).map((entry) => ({ ...entry }));
    });
  }

  return {
    blockSize: safeBlockSize,
    quotaFloorBytes: safeQuotaFloor,
    open,
    evictKey,
    listLru,
    stats: () => ({ ...counters }),
  };
}

export const createBlockCache = createOpfsBlockCache;
