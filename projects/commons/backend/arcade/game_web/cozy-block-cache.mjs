// Sockdrive-style 4 MiB sparse OPFS block cache for Cozy Arcade large assets.
// Layout per resource key inside an OPFS directory:
//   - <key>.bin : sparse raw byte backing store (written at exact logical offsets via SyncAccessHandle)
//   - <key>.idx : 24-byte header ('CBIX' v1) + bitset marking fully flushed 4 MiB blocks
//   - lru.json  : LRU metadata enforcing a 1 GiB free-quota floor and optional maxBytes cap
// Guarantees crash-safe flush-before-bit-flip ordering and 1-block sequential read-ahead.

export const DEFAULT_BLOCK_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_QUOTA_FLOOR_BYTES = 1024 * 1024 * 1024; // 1 GiB free headroom floor
export const IDX_MAGIC = 0x43424958; // 'CBIX'
export const IDX_VERSION = 1;
export const IDX_HEADER_BYTES = 24;

const KEY_RE = /^[A-Za-z0-9._-]{1,96}$/;
const LRU_FILE = 'lru.json';
const TEXT_ENC = new TextEncoder();
const TEXT_DEC = new TextDecoder();

export function sanitizeCacheKey(rawKey) {
  const cleaned = String(rawKey || '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || !KEY_RE.test(cleaned)) {
    throw new Error(`Invalid block cache key: ${String(rawKey)}`);
  }
  return cleaned;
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

export function countBlockBits(bitset, blockCount) {
  let count = 0;
  for (let i = 0; i < blockCount; i += 1) {
    if (hasBlockBit(bitset, i)) count += 1;
  }
  return count;
}

function encodeIndex(blockSize, blockCount, fileSize, bitset) {
  const buf = new Uint8Array(IDX_HEADER_BYTES + bitset.length);
  const view = new DataView(buf.buffer);
  view.setUint32(0, IDX_MAGIC, true);
  view.setUint32(4, IDX_VERSION, true);
  view.setUint32(8, blockSize, true);
  view.setUint32(12, blockCount, true);
  view.setFloat64(16, fileSize, true);
  buf.set(bitset, IDX_HEADER_BYTES);
  return buf;
}

function decodeIndex(bytes, expectedBlockSize, expectedBlockCount, expectedFileSize) {
  const bitsetBytes = Math.ceil(expectedBlockCount / 8);
  if (!bytes || bytes.byteLength < IDX_HEADER_BYTES + bitsetBytes) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== IDX_MAGIC) return null;
  if (view.getUint32(4, true) !== IDX_VERSION) return null;
  if (view.getUint32(8, true) !== expectedBlockSize) return null;
  if (view.getUint32(12, true) !== expectedBlockCount) return null;
  if (view.getFloat64(16, true) !== expectedFileSize) return null;
  return bytes.slice(IDX_HEADER_BYTES, IDX_HEADER_BYTES + bitsetBytes);
}

async function readAllHandle(handle) {
  const size = await handle.getSize();
  if (size <= 0) return new Uint8Array(0);
  const out = new Uint8Array(size);
  let pos = 0;
  while (pos < size) {
    const n = await handle.read(out.subarray(pos), { at: pos });
    if (!Number.isFinite(n) || n <= 0) break;
    pos += n;
  }
  return pos === size ? out : out.subarray(0, pos);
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

export function createBlockCache({
  dir,
  blockSize = DEFAULT_BLOCK_BYTES,
  quotaFloorBytes = DEFAULT_QUOTA_FLOOR_BYTES,
  maxBytes = Infinity,
  estimateStorage = () => globalThis.navigator?.storage?.estimate?.() ?? Promise.resolve(null),
  now = () => Date.now(),
} = {}) {
  if (!dir || typeof dir.getFileHandle !== 'function') {
    throw new Error('createBlockCache requires an OPFS FileSystemDirectoryHandle');
  }
  const safeBlockSize = Math.max(4096, Math.floor(blockSize));
  const safeQuotaFloor = Math.max(0, Math.floor(quotaFloorBytes));
  const safeMaxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : Infinity;

  let lruLoaded = false;
  let lru = { version: 1, entries: {} };
  const openSessions = new Set();
  const counters = { hits: 0, misses: 0, prefetches: 0, evictions: 0 };

  async function loadLru() {
    if (lruLoaded) return lru;
    lruLoaded = true;
    let handle = null;
    try {
      const fh = await dir.getFileHandle(LRU_FILE, { create: false });
      handle = await fh.createSyncAccessHandle();
      const raw = await readAllHandle(handle);
      if (raw.byteLength > 0) {
        const parsed = JSON.parse(TEXT_DEC.decode(raw));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          lru = { version: 1, entries: parsed.entries };
        }
      }
    } catch {
      lru = { version: 1, entries: {} };
    } finally {
      await safeClose(handle);
    }
    return lru;
  }

  async function saveLru() {
    let handle = null;
    try {
      const fh = await dir.getFileHandle(LRU_FILE, { create: true });
      handle = await fh.createSyncAccessHandle();
      const encoded = TEXT_ENC.encode(JSON.stringify(lru));
      await writeAllHandle(handle, encoded, 0, true);
      await handle.flush();
    } finally {
      await safeClose(handle);
    }
  }

  function trackedBytes() {
    let total = 0;
    for (const entry of Object.values(lru.entries)) {
      total += Number(entry.cachedBytes) || 0;
    }
    return total;
  }

  async function evictKey(key) {
    await safeRemove(dir, `${key}.bin`);
    await safeRemove(dir, `${key}.idx`);
    const removed = lru.entries[key];
    delete lru.entries[key];
    counters.evictions += 1;
    await saveLru();
    return Number(removed?.cachedBytes) || 0;
  }

  async function ensureSpace(neededBytes, activeKey) {
    await loadLru();
    const candidates = () => Object.values(lru.entries)
      .filter((entry) => entry.key !== activeKey && !openSessions.has(entry.key))
      .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));

    let estimate = null;
    try {
      estimate = await estimateStorage();
    } catch {
      estimate = null;
    }

    let simulatedFree = (estimate && Number.isFinite(estimate.quota) && Number.isFinite(estimate.usage))
      ? Math.max(0, estimate.quota - estimate.usage)
      : Infinity;

    const needsEviction = () => {
      const belowFloor = Number.isFinite(simulatedFree) && (simulatedFree - neededBytes) < safeQuotaFloor;
      const overMax = Number.isFinite(safeMaxBytes) && (trackedBytes() + neededBytes) > safeMaxBytes;
      return belowFloor || overMax;
    };

    if (!needsEviction()) return;
    for (const candidate of candidates()) {
      if (!needsEviction()) break;
      const freed = await evictKey(candidate.key);
      if (Number.isFinite(simulatedFree)) simulatedFree += freed;
    }
  }

  async function open(rawKey, { fileSize, fetchRange }) {
    const key = sanitizeCacheKey(rawKey);
    const totalSize = Math.max(0, Math.floor(Number(fileSize) || 0));
    if (typeof fetchRange !== 'function') {
      throw new Error('Block cache open() requires a fetchRange(start, end) function');
    }
    await loadLru();

    const blockCount = totalSize === 0 ? 0 : Math.ceil(totalSize / safeBlockSize);
    const bitsetBytes = Math.ceil(blockCount / 8);

    const binFh = await dir.getFileHandle(`${key}.bin`, { create: true });
    const idxFh = await dir.getFileHandle(`${key}.idx`, { create: true });
    const binHandle = await binFh.createSyncAccessHandle();
    const idxHandle = await idxFh.createSyncAccessHandle();

    let bitset = null;
    try {
      const rawIdx = await readAllHandle(idxHandle);
      bitset = decodeIndex(rawIdx, safeBlockSize, blockCount, totalSize);
    } catch {
      bitset = null;
    }

    if (!bitset) {
      bitset = new Uint8Array(bitsetBytes);
      await binHandle.truncate(0);
      await binHandle.flush();
      const header = encodeIndex(safeBlockSize, blockCount, totalSize, bitset);
      await writeAllHandle(idxHandle, header, 0, true);
      await idxHandle.flush();
    }

    let cachedBlocks = countBlockBits(bitset, blockCount);
    const blockByteLength = (blockIndex) => {
      const start = blockIndex * safeBlockSize;
      return Math.max(0, Math.min(safeBlockSize, totalSize - start));
    };
    let cachedBytes = 0;
    for (let i = 0; i < blockCount; i += 1) {
      if (hasBlockBit(bitset, i)) cachedBytes += blockByteLength(i);
    }

    lru.entries[key] = {
      key,
      fileSize: totalSize,
      blockSize: safeBlockSize,
      cachedBlocks,
      cachedBytes,
      lastUsedAt: now(),
    };
    await saveLru();
    openSessions.add(key);

    const inFlight = new Map();
    let closed = false;
    let lastReadBlock = -1;
    let lastEndOffset = -1;

    async function populateBlock(blockIndex, isPrefetch = false) {
      if (closed) throw new Error('Block cache handle is closed');
      if (hasBlockBit(bitset, blockIndex)) return;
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
        if (closed) return;

        // Crash-safe ordering:
        // 1. Write block payload to <key>.bin at its sparse offset.
        // 2. Flush <key>.bin to durable storage BEFORE touching <key>.idx.
        // 3. Flip the bit in <key>.idx and flush <key>.idx.
        try {
          await writeAllHandle(binHandle, bytes, start, false);
          await binHandle.flush();
        } catch (err) {
          if (err?.name === 'QuotaExceededError') {
            await ensureSpace(expectedLen + safeQuotaFloor, key);
            await writeAllHandle(binHandle, bytes, start, false);
            await binHandle.flush();
          } else {
            throw err;
          }
        }

        const byteIdx = blockIndex >>> 3;
        const nextBitByte = bitset[byteIdx] | (1 << (blockIndex & 7));
        const single = new Uint8Array([nextBitByte]);
        await writeAllHandle(idxHandle, single, IDX_HEADER_BYTES + byteIdx, false);
        await idxHandle.flush();
        bitset[byteIdx] = nextBitByte;

        cachedBlocks += 1;
        cachedBytes += expectedLen;
        if (isPrefetch) counters.prefetches += 1;
        lru.entries[key] = {
          key,
          fileSize: totalSize,
          blockSize: safeBlockSize,
          cachedBlocks,
          cachedBytes,
          lastUsedAt: now(),
        };
        await saveLru();
      })();

      inFlight.set(blockIndex, task);
      try {
        await task;
      } finally {
        inFlight.delete(blockIndex);
      }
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

      for (let b = firstBlock; b <= lastBlock; b += 1) {
        if (hasBlockBit(bitset, b)) {
          counters.hits += 1;
        } else {
          counters.misses += 1;
          await populateBlock(b, false);
        }
      }

      const out = new Uint8Array(want);
      let pos = 0;
      while (pos < want) {
        const n = await binHandle.read(out.subarray(pos), { at: start + pos });
        if (!Number.isFinite(n) || n <= 0) break;
        pos += n;
      }

      maybeReadAhead(firstBlock, lastBlock, start, endExclusive);
      lastReadBlock = lastBlock;
      lastEndOffset = endExclusive;
      if (lru.entries[key]) lru.entries[key].lastUsedAt = now();
      return pos === want ? out : out.subarray(0, pos);
    }

    async function waitPrefetches() {
      if (inFlight.size === 0) return;
      await Promise.allSettled(Array.from(inFlight.values()));
    }

    async function close() {
      if (closed) return;
      closed = true;
      await waitPrefetches();
      openSessions.delete(key);
      await safeClose(binHandle);
      await safeClose(idxHandle);
    }

    return {
      key,
      fileSize: totalSize,
      blockSize: safeBlockSize,
      blockCount,
      read,
      hasBlock: (blockIndex) => hasBlockBit(bitset, blockIndex),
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
    await loadLru();
    return Object.values(lru.entries).map((entry) => ({ ...entry }));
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
