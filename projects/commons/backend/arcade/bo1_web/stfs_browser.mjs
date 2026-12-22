/**
 * Streaming Xbox 360 STFS (CON / PIRS / LIVE) reader, Title Update extractor,
 * and DLC container stager for browser OPFS.
 *
 * Pure ES module, zero dependencies (imports path sanitization from xiso_browser.mjs).
 * Byte layouts and L0/L1/L2 hash-table block math match tools/inspect/stfs_extract.py
 * and sdk/src/filesystem/devices/stfs_container_device.cpp.
 */

import { sanitizePathComponent, sanitizeRelativePath } from './xiso_browser.mjs';

export const STFS_BLOCK_SIZE = 0x1000;
export const STFS_MIN_HEADER_SIZE = 0x971A;
export const STFS_END_OF_CHAIN = 0xFFFFFF;
export const STFS_BLOCKS_PER_LEVEL = Object.freeze([170, 170 * 170, 170 * 170 * 170]);
export const STFS_DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
export const STFS_MAX_DIR_DEPTH = 64;
export const STFS_MAX_ENTRIES = 65535;
export const STFS_MAX_FILE_TABLE_BLOCKS = 1024;

export const STFS_MAGICS = Object.freeze(['CON ', 'PIRS', 'LIVE']);

export const STFS_CONTENT_TYPE = Object.freeze({
  SAVED_GAME: 0x00000001,
  MARKETPLACE: 0x00000002,
  PUBLISHER: 0x00000003,
  GAMES_ON_DEMAND: 0x00007000,
  GAME_DEMO: 0x00080000,
  VIDEO: 0x00090000,
  TITLE_UPDATE: 0x000B0000,
  ARCADE_TITLE: 0x000D0000,
});

export const BO1_TITLE_ID = 0x41560855;
export const BO1_TITLE_ID_HEX = '41560855';

const HEADER_READ_LENGTH = 0x1711;
const CONTENT_TYPE_LABELS = new Map([
  [STFS_CONTENT_TYPE.SAVED_GAME, 'Saved Game'],
  [STFS_CONTENT_TYPE.MARKETPLACE, 'Marketplace / DLC'],
  [STFS_CONTENT_TYPE.PUBLISHER, 'Publisher'],
  [STFS_CONTENT_TYPE.GAMES_ON_DEMAND, 'Games on Demand'],
  [STFS_CONTENT_TYPE.GAME_DEMO, 'Game Demo'],
  [STFS_CONTENT_TYPE.VIDEO, 'Video'],
  [STFS_CONTENT_TYPE.TITLE_UPDATE, 'Title Update'],
  [STFS_CONTENT_TYPE.ARCADE_TITLE, 'Arcade Title'],
]);

function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function checkAbort(signal) {
  if (signal && signal.aborted) {
    throw createAbortError('STFS operation cancelled');
  }
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function readUint24LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function decodeUtf16BEZ(bytes, offset, byteLength) {
  const end = Math.min(bytes.length, offset + byteLength);
  let out = '';
  for (let i = offset; i + 1 < end; i += 2) {
    const code = (bytes[i] << 8) | bytes[i + 1];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out.trim();
}

function decodeAsciiName(bytes, offset, length) {
  let out = '';
  for (let i = 0; i < length; ++i) {
    const b = bytes[offset + i];
    if (b < 0x20 || b >= 0x7f) {
      throw new Error(`Invalid STFS filename byte 0x${b.toString(16)}`);
    }
    out += String.fromCharCode(b);
  }
  return out;
}

async function readSliceBytes(file, start, length, signal) {
  checkAbort(signal);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0) {
    throw new Error(`Invalid STFS read range: start=${start}, length=${length}`);
  }
  if (start + length > file.size) {
    throw new Error(`STFS truncated: read [0x${start.toString(16)}, +${length}) exceeds file size ${file.size}`);
  }
  if (length === 0) return new Uint8Array(0);
  const buf = await file.slice(start, start + length).arrayBuffer();
  checkAbort(signal);
  if (buf.byteLength !== length) {
    throw new Error(`STFS short read at 0x${start.toString(16)}: got ${buf.byteLength} of ${length} bytes`);
  }
  return new Uint8Array(buf);
}

function formatHex32(value) {
  return (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function contentTypeLabel(contentType) {
  return CONTENT_TYPE_LABELS.get(contentType >>> 0) || `Unknown (0x${formatHex32(contentType)})`;
}

/**
 * Fast magic check for Xbox 360 STFS packages ("CON ", "PIRS", "LIVE" at offset 0).
 */
export async function isStfsBlob(file, { signal } = {}) {
  if (!file || typeof file.slice !== 'function' || typeof file.size !== 'number' || file.size < 4) {
    return false;
  }
  const head = await readSliceBytes(file, 0, 4, signal);
  const magic = String.fromCharCode(head[0], head[1], head[2], head[3]);
  return STFS_MAGICS.includes(magic);
}

/**
 * Parse and validate an Xbox 360 STFS package header and volume descriptor.
 */
export async function parseStfsHeader(file, { signal } = {}) {
  checkAbort(signal);
  if (!file || typeof file.slice !== 'function' || typeof file.size !== 'number') {
    throw new Error('Invalid STFS input: expected a File or Blob');
  }
  if (file.size < 4) {
    throw new Error(`STFS file too small (${file.size} bytes)`);
  }
  const magicBytes = await readSliceBytes(file, 0, 4, signal);
  const magic = String.fromCharCode(magicBytes[0], magicBytes[1], magicBytes[2], magicBytes[3]);
  if (!STFS_MAGICS.includes(magic)) {
    throw new Error(`Not an Xbox 360 STFS package (magic "${magic}")`);
  }
  if (file.size < STFS_MIN_HEADER_SIZE) {
    throw new Error(`STFS file is truncated (${file.size} bytes; minimum header size is ${STFS_MIN_HEADER_SIZE} bytes)`);
  }

  const head = await readSliceBytes(file, 0, HEADER_READ_LENGTH, signal);
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);

  const headerSize = view.getUint32(0x340, false);
  const contentType = view.getUint32(0x344, false);
  const metadataVersion = view.getUint32(0x348, false);
  const contentSizeHi = view.getUint32(0x34C, false);
  const contentSizeLo = view.getUint32(0x350, false);
  const contentSize = contentSizeHi * 0x100000000 + contentSizeLo;
  const titleId = view.getUint32(0x360, false);

  const vdOffset = 0x379;
  const descriptorLength = head[vdOffset];
  const descriptorVersion = head[vdOffset + 1];
  const flags = head[vdOffset + 2];
  const readOnly = (flags & 1) !== 0;
  const rootActive = (flags & 2) !== 0;
  const fileTableBlockCount = view.getUint16(vdOffset + 3, true);
  const fileTableBlockNumber = readUint24LE(head, vdOffset + 5);
  const totalBlocks = view.getUint32(vdOffset + 0x1C, false);
  const freeBlocks = view.getUint32(vdOffset + 0x20, false);

  const dataFileCount = view.getUint32(0x39D, false);
  const volumeType = view.getUint32(0x3A9, false);

  if (headerSize < STFS_MIN_HEADER_SIZE) {
    throw new Error(`Invalid STFS header_size 0x${headerSize.toString(16)} (expected >= 0x${STFS_MIN_HEADER_SIZE.toString(16)})`);
  }
  const dataBaseOffset = Math.ceil(headerSize / STFS_BLOCK_SIZE) * STFS_BLOCK_SIZE;
  if (dataBaseOffset > file.size) {
    throw new Error(`STFS file is truncated: data base 0x${dataBaseOffset.toString(16)} exceeds file size ${file.size}`);
  }
  if (volumeType === 0) {
    if (descriptorLength !== 0x24) {
      throw new Error(`Invalid STFS volume descriptor length 0x${descriptorLength.toString(16)} (expected 0x24)`);
    }
    if (totalBlocks > STFS_BLOCKS_PER_LEVEL[2]) {
      throw new Error(`STFS total block count ${totalBlocks} exceeds maximum addressable blocks (${STFS_BLOCKS_PER_LEVEL[2]})`);
    }
    if (fileTableBlockCount > STFS_MAX_FILE_TABLE_BLOCKS) {
      throw new Error(`STFS file table block count ${fileTableBlockCount} exceeds safety limit (${STFS_MAX_FILE_TABLE_BLOCKS})`);
    }
  }

  let displayName = '';
  for (let slot = 0; slot < 9; ++slot) {
    displayName = decodeUtf16BEZ(head, 0x411 + slot * 0x100, 0x100);
    if (displayName) break;
  }
  const titleName = decodeUtf16BEZ(head, 0x1691, 0x80);

  const blocksPerHashTable = readOnly ? 1 : 2;
  const blockStep0 = STFS_BLOCKS_PER_LEVEL[0] + blocksPerHashTable;
  const blockStep1 = STFS_BLOCKS_PER_LEVEL[1] + (STFS_BLOCKS_PER_LEVEL[0] + 1) * blocksPerHashTable;
  const titleIdHex = formatHex32(titleId);

  return {
    magic,
    headerSize,
    dataBaseOffset,
    contentType,
    contentTypeHex: formatHex32(contentType),
    contentTypeName: contentTypeLabel(contentType),
    metadataVersion,
    contentSize,
    titleId,
    titleIdHex,
    isBlackOps: titleId === BO1_TITLE_ID,
    displayName,
    titleName,
    volumeType,
    dataFileCount,
    descriptorVersion,
    flags,
    readOnly,
    rootActive,
    blocksPerHashTable,
    blockStep0,
    blockStep1,
    fileTableBlockCount,
    fileTableBlockNumber,
    totalBlocks,
    freeBlocks,
  };
}

/**
 * Open an STFS package for block-level reading and streaming extraction.
 */
export async function openStfs(file, { signal } = {}) {
  const header = await parseStfsHeader(file, { signal });
  if (header.volumeType !== 0) {
    throw new Error(`Unsupported XContent volume type ${header.volumeType} (expected STFS = 0)`);
  }

  const hashTableCache = new Map();
  let cachedEntries = null;

  function blockToOffset(blockIndex) {
    if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= header.totalBlocks) {
      throw new Error(`STFS block index ${blockIndex} out of range [0, ${header.totalBlocks})`);
    }
    let base = STFS_BLOCKS_PER_LEVEL[0];
    let block = blockIndex;
    for (let i = 0; i < 3; ++i) {
      block += Math.floor((blockIndex + base) / base) * header.blocksPerHashTable;
      if (blockIndex < base) break;
      base *= STFS_BLOCKS_PER_LEVEL[0];
    }
    return header.dataBaseOffset + block * STFS_BLOCK_SIZE;
  }

  function hashBlockNumber(blockIndex, level) {
    if (level === 0) {
      if (blockIndex < STFS_BLOCKS_PER_LEVEL[0]) return 0;
      let block = Math.floor(blockIndex / STFS_BLOCKS_PER_LEVEL[0]) * header.blockStep0;
      block += (Math.floor(blockIndex / STFS_BLOCKS_PER_LEVEL[1]) + 1) * header.blocksPerHashTable;
      return blockIndex < STFS_BLOCKS_PER_LEVEL[1] ? block : block + header.blocksPerHashTable;
    }
    if (level === 1) {
      if (blockIndex < STFS_BLOCKS_PER_LEVEL[1]) return header.blockStep0;
      return Math.floor(blockIndex / STFS_BLOCKS_PER_LEVEL[1]) * header.blockStep1 + header.blocksPerHashTable;
    }
    return header.blockStep1;
  }

  function hashBlockOffset(blockIndex, level) {
    return header.dataBaseOffset + hashBlockNumber(blockIndex, level) * STFS_BLOCK_SIZE;
  }

  async function loadHashTable(offset, sig) {
    let table = hashTableCache.get(offset);
    if (!table) {
      table = await readSliceBytes(file, offset, STFS_BLOCK_SIZE, sig);
      // Cap hash-table cache size (~8 MiB max for massive packages)
      if (hashTableCache.size >= 2048) {
        const firstKey = hashTableCache.keys().next().value;
        hashTableCache.delete(firstKey);
      }
      hashTableCache.set(offset, table);
    }
    return table;
  }

  async function getNextBlock(blockIndex, { signal: sig } = {}) {
    if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= header.totalBlocks) {
      throw new Error(`STFS block index ${blockIndex} out of range [0, ${header.totalBlocks})`);
    }
    let secondary = 0;
    if (!header.readOnly) {
      secondary = header.rootActive ? STFS_BLOCK_SIZE : 0;
      if (header.totalBlocks > STFS_BLOCKS_PER_LEVEL[0]) {
        if (header.totalBlocks > STFS_BLOCKS_PER_LEVEL[1]) {
          const t2 = await loadHashTable(hashBlockOffset(blockIndex, 2) + secondary, sig);
          const rec2 = Math.floor(blockIndex / STFS_BLOCKS_PER_LEVEL[1]) % STFS_BLOCKS_PER_LEVEL[0];
          secondary = (t2[rec2 * 24 + 20] & 0x40) !== 0 ? STFS_BLOCK_SIZE : 0;
        }
        const t1 = await loadHashTable(hashBlockOffset(blockIndex, 1) + secondary, sig);
        const rec1 = Math.floor(blockIndex / STFS_BLOCKS_PER_LEVEL[0]) % STFS_BLOCKS_PER_LEVEL[0];
        secondary = (t1[rec1 * 24 + 20] & 0x40) !== 0 ? STFS_BLOCK_SIZE : 0;
      }
    }
    const t0 = await loadHashTable(hashBlockOffset(blockIndex, 0) + secondary, sig);
    const rec0 = (blockIndex % STFS_BLOCKS_PER_LEVEL[0]) * 24 + 20;
    const view = new DataView(t0.buffer, t0.byteOffset, t0.byteLength);
    return view.getUint32(rec0, false) & 0xFFFFFF;
  }

  async function listEntries({ signal: sig } = {}) {
    if (cachedEntries) return cachedEntries;
    checkAbort(sig);
    if (header.fileTableBlockCount === 0) {
      cachedEntries = [];
      return cachedEntries;
    }

    const raw = [];
    const seenFtBlocks = new Set();
    let tableBlock = header.fileTableBlockNumber;

    for (let b = 0; b < header.fileTableBlockCount; ++b) {
      checkAbort(sig);
      if (tableBlock === STFS_END_OF_CHAIN) {
        throw new Error(`STFS file table chain ended early at block ${b} of ${header.fileTableBlockCount}`);
      }
      if (tableBlock < 0 || tableBlock >= header.totalBlocks) {
        throw new Error(`STFS file table block ${tableBlock} out of range [0, ${header.totalBlocks})`);
      }
      if (seenFtBlocks.has(tableBlock)) {
        throw new Error(`STFS file table cycle detected at block ${tableBlock}`);
      }
      seenFtBlocks.add(tableBlock);

      const blockBytes = await readSliceBytes(file, blockToOffset(tableBlock), STFS_BLOCK_SIZE, sig);
      const view = new DataView(blockBytes.buffer, blockBytes.byteOffset, blockBytes.byteLength);

      for (let i = 0; i < STFS_BLOCK_SIZE / 0x40; ++i) {
        const at = i * 0x40;
        if (blockBytes[at] === 0) break;

        if (raw.length >= STFS_MAX_ENTRIES) {
          throw new Error(`STFS entry count exceeds maximum (${STFS_MAX_ENTRIES})`);
        }
        const flags = blockBytes[at + 0x28];
        const nameLen = flags & 0x3F;
        if (nameLen === 0 || nameLen > 40) {
          throw new Error(`STFS directory entry ${raw.length} has invalid name length ${nameLen}`);
        }
        const rawName = decodeAsciiName(blockBytes, at, nameLen);
        const name = sanitizePathComponent(rawName, 'STFS entry');
        const isDirectory = (flags & 0x80) !== 0;
        const contiguous = (flags & 0x40) !== 0;
        const validBlocks = readUint24LE(blockBytes, at + 0x29);
        const allocatedBlocks = readUint24LE(blockBytes, at + 0x2C);
        const startBlock = readUint24LE(blockBytes, at + 0x2F);
        const parentIndex = view.getUint16(at + 0x32, false);
        const size = view.getUint32(at + 0x34, false);

        raw.push({
          index: raw.length,
          name,
          isDirectory,
          contiguous,
          validBlocks,
          allocatedBlocks,
          startBlock,
          parentIndex,
          size,
        });
      }

      if (b + 1 < header.fileTableBlockCount) {
        tableBlock = await getNextBlock(tableBlock, { signal: sig });
      }
    }

    for (const entry of raw) {
      const parts = [entry.name];
      const seenParents = new Set([entry.index]);
      let parent = entry.parentIndex;
      while (parent !== 0xFFFF) {
        if (parent >= raw.length) {
          throw new Error(`STFS entry "${entry.name}" references invalid parent directory index ${parent}`);
        }
        if (!raw[parent].isDirectory) {
          throw new Error(`STFS entry "${entry.name}" parent index ${parent} is not a directory`);
        }
        if (seenParents.has(parent)) {
          throw new Error(`STFS directory parent cycle detected at "${entry.name}"`);
        }
        if (parts.length > STFS_MAX_DIR_DEPTH) {
          throw new Error(`STFS directory depth exceeds maximum (${STFS_MAX_DIR_DEPTH}) at "${entry.name}"`);
        }
        seenParents.add(parent);
        parts.unshift(raw[parent].name);
        parent = raw[parent].parentIndex;
      }
      entry.path = parts.join('/');
    }

    cachedEntries = raw;
    return cachedEntries;
  }

  /**
   * Stream a single STFS file entry into a FileSystemWritableFileStream (or compatible writer),
   * coalescing physically adjacent blocks into up to chunkBytes Blob.slice() writes.
   */
  async function streamEntryToWritable(entry, writable, {
    signal: sig,
    chunkBytes = STFS_DEFAULT_CHUNK_BYTES,
    onChunk,
  } = {}) {
    checkAbort(sig);
    if (entry.isDirectory) {
      throw new Error(`Cannot read directory entry "${entry.path}" as a file`);
    }
    if (entry.size === 0) return;

    const seenBlocks = new Set();
    let blockIndex = entry.startBlock;
    let remaining = entry.size;
    let runStart = -1;
    let runLength = 0;

    const flushRun = async () => {
      if (runLength <= 0) return;
      checkAbort(sig);
      const slice = file.slice(runStart, runStart + runLength);
      await writable.write(slice);
      if (onChunk) onChunk(runLength);
      runStart = -1;
      runLength = 0;
    };

    while (remaining > 0) {
      checkAbort(sig);
      if (blockIndex === STFS_END_OF_CHAIN) {
        throw new Error(`STFS file "${entry.path}" block chain ended ${remaining} bytes early`);
      }
      if (blockIndex < 0 || blockIndex >= header.totalBlocks) {
        throw new Error(`STFS file "${entry.path}" references out-of-range block ${blockIndex} (totalBlocks=${header.totalBlocks})`);
      }
      if (seenBlocks.has(blockIndex)) {
        throw new Error(`STFS block chain cycle detected in "${entry.path}" at block ${blockIndex}`);
      }
      seenBlocks.add(blockIndex);

      const byteOffset = blockToOffset(blockIndex);
      const take = Math.min(STFS_BLOCK_SIZE, remaining);
      if (byteOffset + take > file.size) {
        throw new Error(`STFS truncated: "${entry.path}" block ${blockIndex} at 0x${byteOffset.toString(16)} exceeds file size ${file.size}`);
      }

      if (runLength > 0 && runStart + runLength === byteOffset && runLength + take <= chunkBytes) {
        runLength += take;
      } else {
        await flushRun();
        runStart = byteOffset;
        runLength = take;
      }

      remaining -= take;
      if (remaining > 0) {
        blockIndex = entry.contiguous
          ? blockIndex + 1
          : await getNextBlock(blockIndex, { signal: sig });
      }
    }

    await flushRun();
  }

  /**
   * Read an STFS file entry completely into a Uint8Array (primarily for unit tests / small files).
   */
  async function readEntryBytes(entry, { signal: sig } = {}) {
    const out = new Uint8Array(entry.size);
    let pos = 0;
    await streamEntryToWritable(entry, {
      async write(blob) {
        const buf = new Uint8Array(await blob.arrayBuffer());
        out.set(buf, pos);
        pos += buf.length;
      },
    }, { signal: sig });
    if (pos !== entry.size) {
      throw new Error(`STFS short read for "${entry.path}": got ${pos} of ${entry.size} bytes`);
    }
    return out;
  }

  return {
    header,
    blockToOffset,
    hashBlockNumber,
    hashBlockOffset,
    getNextBlock,
    listEntries,
    streamEntryToWritable,
    readEntryBytes,
  };
}

/**
 * Inspect an STFS file and classify whether it is a Title Update (e.g. TU11
 * containing default.xexp / default_mp.xexp) or a Marketplace / DLC package.
 */
export async function inspectStfsPackage(file, { signal } = {}) {
  const header = await parseStfsHeader(file, { signal });
  let entries = [];
  if (header.volumeType === 0) {
    const pkg = await openStfs(file, { signal });
    entries = await pkg.listEntries({ signal });
  }
  const files = entries.filter((e) => !e.isDirectory);
  const xexpFiles = files.filter((e) => /\.xexp$/i.test(e.name));
  const hasDefaultXexp = files.some((e) => /^default(_mp)?\.xexp$/i.test(e.name));
  const isTitleUpdate = header.contentType === STFS_CONTENT_TYPE.TITLE_UPDATE || xexpFiles.length > 0;
  const isDlc = header.contentType === STFS_CONTENT_TYPE.MARKETPLACE && xexpFiles.length === 0;
  const suggestedRole = (xexpFiles.length > 0 || (header.contentType === STFS_CONTENT_TYPE.TITLE_UPDATE && files.length > 0))
    ? 'title-update'
    : 'dlc';

  return {
    header,
    entries,
    files,
    xexpFiles,
    hasXexp: xexpFiles.length > 0,
    hasDefaultXexp,
    isTitleUpdate,
    isDlc,
    suggestedRole,
  };
}

async function ensureDirectory(rootDirHandle, parts, cache) {
  if (parts.length === 0) return rootDirHandle;
  let current = rootDirHandle;
  let key = '';
  for (const part of parts) {
    key = key ? `${key}/${part}` : part;
    let next = cache.get(key);
    if (!next) {
      next = await current.getDirectoryHandle(part, { create: true });
      cache.set(key, next);
    }
    current = next;
  }
  return current;
}

/**
 * Extract files (such as TU11 default.xexp / default_mp.xexp and patch files)
 * from an STFS package directly into an OPFS directory handle (`bo1-game/`).
 *
 * When `flattenXexp` is true (default), `.xexp` patch files are placed directly
 * at the root of `targetDirHandle` so UserModule finds `game:\default.xexp`
 * right beside `game:\default.xex`.
 */
export async function extractStfsToOpfs(file, targetDirHandle, {
  signal,
  chunkBytes = STFS_DEFAULT_CHUNK_BYTES,
  onProgress,
  onlyXexp = false,
  flattenXexp = true,
  filter,
} = {}) {
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error(`Invalid chunkBytes: ${chunkBytes}`);
  }
  checkAbort(signal);

  const startedAt = nowMs();
  const pkg = await openStfs(file, { signal });
  const allEntries = await pkg.listEntries({ signal });
  let selected = allEntries.filter((e) => !e.isDirectory);
  if (onlyXexp) {
    selected = selected.filter((e) => /\.xexp$/i.test(e.name));
  }
  if (typeof filter === 'function') {
    selected = selected.filter(filter);
  }

  const filesTotal = selected.length;
  const bytesTotal = selected.reduce((sum, e) => sum + e.size, 0);
  let filesDone = 0;
  let bytesDone = 0;

  const emitProgress = (currentFile) => {
    if (!onProgress) return;
    const elapsedSec = Math.max((nowMs() - startedAt) / 1000, 0.001);
    const mbPerSec = (bytesDone / (1024 * 1024)) / elapsedSec;
    onProgress({
      filesDone,
      filesTotal,
      bytesDone,
      bytesTotal,
      currentFile,
      mbPerSec,
      header: pkg.header,
    });
  };

  emitProgress('');

  const dirCache = new Map();
  const extractedFiles = [];

  for (const entry of selected) {
    checkAbort(signal);
    const destPath = (flattenXexp && /\.xexp$/i.test(entry.name)) ? entry.name : entry.path;
    const parts = sanitizeRelativePath(destPath, 'STFS output path');
    const leaf = parts.pop();
    const parentHandle = await ensureDirectory(targetDirHandle, parts, dirCache);
    const fileHandle = await parentHandle.getFileHandle(leaf, { create: true });
    let writable = await fileHandle.createWritable();
    try {
      await pkg.streamEntryToWritable(entry, writable, {
        signal,
        chunkBytes,
        onChunk(written) {
          bytesDone += written;
          emitProgress(destPath);
        },
      });
      checkAbort(signal);
      await writable.close();
      writable = null;
    } catch (err) {
      if (writable) {
        await writable.abort().catch(() => {});
      }
      throw err;
    }
    ++filesDone;
    extractedFiles.push(destPath);
    emitProgress(destPath);
  }

  return {
    header: pkg.header,
    filesExtracted: filesDone,
    bytesExtracted: bytesDone,
    files: extractedFiles,
    elapsedMs: nowMs() - startedAt,
  };
}

/**
 * Stream an STFS DLC container directly into OPFS `bo1-content/dlc/` in
 * 2-4 MiB chunks with zero full-file RAM copy, returning parsed STFS metadata
 * (displayName, titleIdHex, isBlackOps, contentTypeName, etc.).
 */
export async function stageStfsDlcToOpfs(file, dlcDirHandle, {
  signal,
  chunkBytes = STFS_DEFAULT_CHUNK_BYTES,
  filename,
  onProgress,
} = {}) {
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error(`Invalid chunkBytes: ${chunkBytes}`);
  }
  checkAbort(signal);

  const startedAt = nowMs();
  const header = await parseStfsHeader(file, { signal });
  const rawName = (filename || file.name || 'dlc_package.stfs').split(/[\\/]/).pop();
  const safeName = sanitizePathComponent(rawName, 'DLC filename');

  const bytesTotal = file.size;
  let bytesDone = 0;

  const emitProgress = (filesDone) => {
    if (!onProgress) return;
    const elapsedSec = Math.max((nowMs() - startedAt) / 1000, 0.001);
    const mbPerSec = (bytesDone / (1024 * 1024)) / elapsedSec;
    onProgress({
      filesDone,
      filesTotal: 1,
      bytesDone,
      bytesTotal,
      currentFile: safeName,
      mbPerSec,
      header,
    });
  };

  emitProgress(0);

  const fileHandle = await dlcDirHandle.getFileHandle(safeName, { create: true });
  let writable = await fileHandle.createWritable();
  try {
    for (let pos = 0; pos < file.size; pos += chunkBytes) {
      checkAbort(signal);
      const end = Math.min(pos + chunkBytes, file.size);
      await writable.write(file.slice(pos, end));
      bytesDone += (end - pos);
      emitProgress(0);
    }
    checkAbort(signal);
    await writable.close();
    writable = null;
  } catch (err) {
    if (writable) {
      await writable.abort().catch(() => {});
    }
    throw err;
  }

  emitProgress(1);

  return {
    header,
    filename: safeName,
    bytesWritten: bytesDone,
    elapsedMs: nowMs() - startedAt,
  };
}
