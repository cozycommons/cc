/**
 * Streaming Xbox 360 XISO (XDVDFS) reader and OPFS extractor.
 *
 * Pure ES module, zero dependencies. Reads only directory tables and streams
 * file payloads via File/Blob.slice() in 2-4 MiB chunks directly into OPFS
 * FileSystemWritableFileStream so a 7-8 GB disc image never enters RAM.
 *
 * Layout matches tools/xiso_extract.py:
 *   - Volume descriptor at partitionOffset + 32 * 2048
 *   - 20-byte ASCII magic "MICROSOFT*XBOX*MEDIA", uint32 LE rootSector, uint32 LE rootSize
 *   - Directory entries form a binary search tree addressed in 4-byte units from dir start:
 *     <uint16 left, uint16 right, uint32 startSector, uint32 length, uint8 attr, uint8 nameLen>
 */

export const XISO_SECTOR_SIZE = 2048;
export const XISO_VOLUME_DESCRIPTOR_SECTOR = 32;
export const XISO_MAGIC_TEXT = 'MICROSOFT*XBOX*MEDIA';
export const XISO_ATTR_DIRECTORY = 0x10;
export const XISO_DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
export const XISO_MAX_DIR_DEPTH = 64;
export const XISO_MAX_DIR_BYTES = 64 * 1024 * 1024;
export const XISO_MAX_ENTRIES = 200000;

export const XISO_PARTITION_OFFSETS = Object.freeze([
  Object.freeze({ offset: 0x00000000, label: 'Raw XISO' }),
  Object.freeze({ offset: 0x0FD90000, label: 'XGD2 / Redump' }),
  Object.freeze({ offset: 0x02080000, label: 'XGD3' }),
  Object.freeze({ offset: 0x18300000, label: 'XGD1' }),
  Object.freeze({ offset: 0x00040000, label: 'Alternate XISO (0x40000)' }),
]);

const MAGIC_BYTES = new Uint8Array(XISO_MAGIC_TEXT.length);
for (let i = 0; i < XISO_MAGIC_TEXT.length; ++i) {
  MAGIC_BYTES[i] = XISO_MAGIC_TEXT.charCodeAt(i);
}

const RESERVED_WIN_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const INVALID_COMPONENT_CHARS = /[\x00-\x1f\x7f<>:"/\\|?*]/;

function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function checkAbort(signal) {
  if (signal && signal.aborted) {
    throw createAbortError('XISO extraction cancelled');
  }
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Validate and return a single path component for OPFS / Windows safety.
 * Rejects empty names, ".", "..", slashes, control characters, Windows invalid
 * characters, trailing dots/spaces, and Windows reserved device names.
 */
export function sanitizePathComponent(name, context = 'path component') {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(`Invalid ${context}: empty name`);
  }
  if (name.length > 255) {
    throw new Error(`Invalid ${context}: name exceeds 255 characters`);
  }
  if (name === '.' || name === '..') {
    throw new Error(`Invalid ${context}: path traversal "${name}" is not allowed`);
  }
  if (INVALID_COMPONENT_CHARS.test(name)) {
    throw new Error(`Invalid ${context}: forbidden character in "${name}"`);
  }
  if (/[ .]$/.test(name)) {
    throw new Error(`Invalid ${context}: trailing dot or space in "${name}"`);
  }
  if (RESERVED_WIN_NAME.test(name)) {
    throw new Error(`Invalid ${context}: reserved device name "${name}"`);
  }
  return name;
}

/**
 * Validate a relative POSIX-style path ("a/b/c") and return its sanitized parts.
 */
export function sanitizeRelativePath(relPath, context = 'path') {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new Error(`Invalid ${context}: empty path`);
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`Invalid ${context}: absolute path "${relPath}" is not allowed`);
  }
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length; ++i) {
    sanitizePathComponent(parts[i], context);
  }
  return parts;
}

async function readSliceBytes(file, start, length, signal) {
  checkAbort(signal);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0) {
    throw new Error(`Invalid XISO read range: start=${start}, length=${length}`);
  }
  if (start + length > file.size) {
    throw new Error(`XISO truncated: read [${start}, ${start + length}) exceeds file size ${file.size}`);
  }
  if (length === 0) return new Uint8Array(0);
  const buf = await file.slice(start, start + length).arrayBuffer();
  checkAbort(signal);
  if (buf.byteLength !== length) {
    throw new Error(`XISO short read at offset 0x${start.toString(16)}: got ${buf.byteLength} of ${length} bytes`);
  }
  return new Uint8Array(buf);
}

function matchesMagic(bytes, offset = 0) {
  if (bytes.length - offset < MAGIC_BYTES.length) return false;
  for (let i = 0; i < MAGIC_BYTES.length; ++i) {
    if (bytes[offset + i] !== MAGIC_BYTES[i]) return false;
  }
  return true;
}

function decodeAsciiChecked(bytes, start, length) {
  let out = '';
  for (let i = 0; i < length; ++i) {
    const b = bytes[start + i];
    if (b < 0x20 || b >= 0x7f) {
      throw new Error(`Invalid XISO filename byte 0x${b.toString(16)} in entry name`);
    }
    out += String.fromCharCode(b);
  }
  return out;
}

/**
 * Probe known Xbox 360 XISO partition offsets for the XDVDFS volume descriptor
 * at sector 32 (partitionOffset + 32 * 2048).
 *
 * Returns { partitionOffset, label, rootSector, rootSize } or null if not an XISO.
 */
export async function detectXisoPartition(file, { signal } = {}) {
  if (!file || typeof file.slice !== 'function' || typeof file.size !== 'number') {
    return null;
  }
  const vdRelOffset = XISO_VOLUME_DESCRIPTOR_SECTOR * XISO_SECTOR_SIZE;
  const headerBytesNeeded = MAGIC_BYTES.length + 8;

  for (const candidate of XISO_PARTITION_OFFSETS) {
    checkAbort(signal);
    const vdOffset = candidate.offset + vdRelOffset;
    if (vdOffset + headerBytesNeeded > file.size) continue;
    const header = await readSliceBytes(file, vdOffset, headerBytesNeeded, signal);
    if (!matchesMagic(header, 0)) continue;

    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const rootSector = view.getUint32(MAGIC_BYTES.length, true);
    const rootSize = view.getUint32(MAGIC_BYTES.length + 4, true);
    return {
      partitionOffset: candidate.offset,
      label: candidate.label,
      rootSector,
      rootSize,
    };
  }
  return null;
}

/**
 * Fast check whether a File/Blob contains a recognizable Xbox 360 XISO partition.
 */
export async function isXisoBlob(file, options) {
  return (await detectXisoPartition(file, options)) !== null;
}

function parseDirectoryBst(data, dirPath) {
  if (data.length === 0) return [];
  if (data.length < 14) {
    throw new Error(`XISO directory "${dirPath || '/'}" is truncated (${data.length} bytes)`);
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const entries = [];
  const seen = new Set([0]);
  const stack = [0];

  while (stack.length > 0) {
    const off = stack.pop();
    if (off + 14 > data.length) {
      throw new Error(`XISO directory "${dirPath || '/'}" entry at offset ${off} exceeds directory size ${data.length}`);
    }

    const left = view.getUint16(off, true);
    const right = view.getUint16(off + 2, true);
    const startSector = view.getUint32(off + 4, true);
    const length = view.getUint32(off + 8, true);
    const attr = data[off + 12];
    const nameLen = data[off + 13];

    if (left === 0xFFFF && right === 0xFFFF && startSector === 0xFFFFFFFF) {
      continue;
    }

    if (nameLen === 0 || off + 14 + nameLen > data.length) {
      throw new Error(`XISO directory "${dirPath || '/'}" entry at offset ${off} has invalid name length ${nameLen}`);
    }

    const rawName = decodeAsciiChecked(data, off + 14, nameLen);
    const name = sanitizePathComponent(rawName, `XISO entry in "${dirPath || '/'}"`);

    entries.push({
      name,
      startSector,
      size: length,
      attr,
      isDirectory: (attr & XISO_ATTR_DIRECTORY) !== 0,
    });

    if (right !== 0) {
      const rightOff = right * 4;
      if (rightOff + 14 > data.length) {
        throw new Error(`XISO BST right child ${rightOff} out of bounds in "${dirPath || '/'}"`);
      }
      if (seen.has(rightOff)) {
        throw new Error(`XISO BST cycle detected at offset ${rightOff} in "${dirPath || '/'}"`);
      }
      seen.add(rightOff);
      stack.push(rightOff);
    }

    if (left !== 0) {
      const leftOff = left * 4;
      if (leftOff + 14 > data.length) {
        throw new Error(`XISO BST left child ${leftOff} out of bounds in "${dirPath || '/'}"`);
      }
      if (seen.has(leftOff)) {
        throw new Error(`XISO BST cycle detected at offset ${leftOff} in "${dirPath || '/'}"`);
      }
      seen.add(leftOff);
      stack.push(leftOff);
    }
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return entries;
}

/**
 * Parse and validate the entire XISO directory tree iteratively.
 *
 * Returns { partition, entries, files, directories, totalBytes }.
 */
export async function listXisoEntries(file, { signal } = {}) {
  checkAbort(signal);
  const partition = await detectXisoPartition(file, { signal });
  if (!partition) {
    throw new Error('Not a valid Xbox 360 XISO image (MICROSOFT*XBOX*MEDIA volume descriptor not found)');
  }

  const { partitionOffset, rootSector, rootSize } = partition;
  if (rootSize > XISO_MAX_DIR_BYTES) {
    throw new Error(`XISO root directory size ${rootSize} exceeds safety limit`);
  }
  const rootByteOffset = partitionOffset + rootSector * XISO_SECTOR_SIZE;
  if (!Number.isSafeInteger(rootByteOffset) || rootByteOffset < partitionOffset || rootByteOffset + rootSize > file.size) {
    throw new Error(`XISO root directory [0x${rootByteOffset.toString(16)}, +${rootSize}) exceeds image size ${file.size}`);
  }

  const entries = [];
  const files = [];
  const directories = [];
  let totalBytes = 0;

  // Iterative DFS over directories. Each frame carries its own ancestor sector set
  // to catch directory cycles while allowing disjoint empty directories (size === 0).
  const dirStack = [{
    sector: rootSector,
    size: rootSize,
    relPath: '',
    depth: 0,
    ancestors: new Set([rootSector]),
  }];

  while (dirStack.length > 0) {
    checkAbort(signal);
    const frame = dirStack.pop();
    if (frame.size === 0) continue;

    const dirOffset = partitionOffset + frame.sector * XISO_SECTOR_SIZE;
    const dirBytes = await readSliceBytes(file, dirOffset, frame.size, signal);
    const children = parseDirectoryBst(dirBytes, frame.relPath);

    const subdirsToPush = [];
    for (const child of children) {
      if (entries.length >= XISO_MAX_ENTRIES) {
        throw new Error(`XISO entry count exceeds safety limit (${XISO_MAX_ENTRIES})`);
      }
      const path = frame.relPath ? `${frame.relPath}/${child.name}` : child.name;
      const byteOffset = partitionOffset + child.startSector * XISO_SECTOR_SIZE;

      if (child.isDirectory) {
        const nextDepth = frame.depth + 1;
        if (nextDepth > XISO_MAX_DIR_DEPTH) {
          throw new Error(`XISO directory depth exceeds maximum (${XISO_MAX_DIR_DEPTH}) at "${path}"`);
        }
        if (child.size > XISO_MAX_DIR_BYTES) {
          throw new Error(`XISO directory "${path}" size ${child.size} exceeds safety limit`);
        }
        if (child.size > 0) {
          if (!Number.isSafeInteger(byteOffset) || byteOffset < partitionOffset || byteOffset + child.size > file.size) {
            throw new Error(`XISO directory "${path}" at offset 0x${byteOffset.toString(16)} (+${child.size}) exceeds image size ${file.size}`);
          }
          if (frame.ancestors.has(child.startSector)) {
            throw new Error(`XISO directory cycle detected at "${path}" (sector ${child.startSector})`);
          }
        }
        const dirEntry = {
          path,
          name: child.name,
          isDirectory: true,
          startSector: child.startSector,
          byteOffset,
          size: child.size,
          attr: child.attr,
        };
        entries.push(dirEntry);
        directories.push(dirEntry);

        if (child.size > 0) {
          const nextAncestors = new Set(frame.ancestors);
          nextAncestors.add(child.startSector);
          subdirsToPush.push({
            sector: child.startSector,
            size: child.size,
            relPath: path,
            depth: nextDepth,
            ancestors: nextAncestors,
          });
        }
      } else {
        if (child.size > 0) {
          if (!Number.isSafeInteger(byteOffset) || byteOffset < partitionOffset || byteOffset + child.size > file.size) {
            throw new Error(`XISO file "${path}" at offset 0x${byteOffset.toString(16)} (+${child.size}) exceeds image size ${file.size}`);
          }
        }
        const fileEntry = {
          path,
          name: child.name,
          isDirectory: false,
          startSector: child.startSector,
          byteOffset,
          size: child.size,
          attr: child.attr,
        };
        entries.push(fileEntry);
        files.push(fileEntry);
        totalBytes += child.size;
      }
    }

    // Push in reverse sorted order so DFS visits subdirectories in lexical order.
    for (let i = subdirsToPush.length - 1; i >= 0; --i) {
      dirStack.push(subdirsToPush[i]);
    }
  }

  return { partition, entries, files, directories, totalBytes };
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
 * Stream-extract an Xbox 360 XISO directly into an OPFS directory handle
 * (e.g. `bo1-game/`).
 *
 * Uses chunked File.slice() writes (default 4 MiB) and aborts open writables
 * on any error or AbortSignal cancellation.
 */
export async function extractXisoToOpfs(file, targetDirHandle, {
  signal,
  chunkBytes = XISO_DEFAULT_CHUNK_BYTES,
  onProgress,
  filter,
} = {}) {
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error(`Invalid chunkBytes: ${chunkBytes}`);
  }
  checkAbort(signal);

  const startedAt = nowMs();
  const parsed = await listXisoEntries(file, { signal });
  const selectedFiles = typeof filter === 'function'
    ? parsed.files.filter(filter)
    : parsed.files;

  const filesTotal = selectedFiles.length;
  const bytesTotal = selectedFiles.reduce((sum, entry) => sum + entry.size, 0);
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
      partition: parsed.partition,
    });
  };

  emitProgress('');

  const dirCache = new Map();
  const extractedFiles = [];

  for (const entry of selectedFiles) {
    checkAbort(signal);
    const parts = sanitizeRelativePath(entry.path, 'XISO entry path');
    const leaf = parts.pop();
    const parentHandle = await ensureDirectory(targetDirHandle, parts, dirCache);
    const fileHandle = await parentHandle.getFileHandle(leaf, { create: true });
    let writable = await fileHandle.createWritable();
    try {
      for (let pos = 0; pos < entry.size; pos += chunkBytes) {
        checkAbort(signal);
        const end = Math.min(pos + chunkBytes, entry.size);
        const slice = file.slice(entry.byteOffset + pos, entry.byteOffset + end);
        await writable.write(slice);
        bytesDone += (end - pos);
        emitProgress(entry.path);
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
    ++filesDone;
    extractedFiles.push(entry.path);
    emitProgress(entry.path);
  }

  return {
    partition: parsed.partition,
    filesExtracted: filesDone,
    bytesExtracted: bytesDone,
    files: extractedFiles,
    elapsedMs: nowMs() - startedAt,
  };
}
