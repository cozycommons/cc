// Dedicated Worker OPFS writer/reader using FileSystemSyncAccessHandle exclusively.
// Safari 15.2+ safe (awaits SyncAccessHandle methods, never calls createWritable() -> zero .crswap files),
// reports download progress at 10 Hz, supports atomic abort, and unlinks partial files on error/abort.

export const PROGRESS_INTERVAL_MS = 100;

export function normalizeOpfsPath(rawPath) {
  if (typeof rawPath !== 'string') throw new Error('OPFS path must be a string');
  const trimmed = rawPath.replace(/\\/g, '/').trim();
  const segments = trimmed.split('/').filter((seg) => seg.length > 0);
  if (!segments.length) throw new Error('OPFS path cannot be empty');
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || /[\0<>:"|?*]/.test(seg)) {
      throw new Error(`Invalid OPFS path segment: ${seg}`);
    }
  }
  return segments;
}

async function resolveParent(root, segments, create) {
  let dir = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(segments[i], { create });
  }
  return { parent: dir, name: segments[segments.length - 1] };
}

async function safeClose(handle) {
  if (!handle) return;
  try {
    await handle.close();
  } catch { /* already closed */ }
}

async function safeUnlink(parent, name) {
  if (!parent || !name) return;
  try {
    await parent.removeEntry(name);
  } catch { /* ignore NotFoundError or cleanup failure */ }
}

function isAbortError(err, controller) {
  return Boolean(controller?.signal?.aborted) || err?.name === 'AbortError';
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError('OPFS write data must be an ArrayBuffer or TypedArray');
}

export function createOpfsWorkerHandler({
  getRoot = () => globalThis.navigator.storage.getDirectory(),
  fetchFn = (url, init) => globalThis.fetch(url, init),
  now = () => (globalThis.performance ? performance.now() : Date.now()),
  post = (msg, transfer) => globalThis.self.postMessage(msg, transfer),
  progressIntervalMs = PROGRESS_INTERVAL_MS,
} = {}) {
  const activeAborts = new Map();
  let rootPromise = null;

  const rootDir = () => {
    if (!rootPromise) rootPromise = Promise.resolve(getRoot());
    return rootPromise;
  };

  async function handleWrite(msg) {
    const segments = normalizeOpfsPath(msg.path);
    const bytes = toUint8Array(msg.data);
    const root = await rootDir();
    const { parent, name } = await resolveParent(root, segments, true);
    const fileHandle = await parent.getFileHandle(name, { create: true });
    let handle = null;
    try {
      handle = await fileHandle.createSyncAccessHandle();
      await handle.truncate(0);
      let written = 0;
      while (written < bytes.byteLength) {
        const view = bytes.subarray(written);
        const n = await handle.write(view, { at: written });
        if (!Number.isFinite(n) || n <= 0) throw new Error('OPFS write returned 0 bytes');
        written += n;
      }
      await handle.flush();
      await handle.close();
      handle = null;
      return { result: { path: segments.join('/'), bytes: written } };
    } catch (err) {
      await safeClose(handle);
      await safeUnlink(parent, name);
      throw err;
    }
  }

  async function handleDownload(msg) {
    const segments = normalizeOpfsPath(msg.path);
    if (typeof msg.url !== 'string' || !msg.url) throw new Error('Download url is required');
    const controller = new AbortController();
    activeAborts.set(msg.id, controller);

    let parent = null;
    let name = null;
    let handle = null;
    let createdFile = false;

    try {
      const root = await rootDir();
      const resolved = await resolveParent(root, segments, true);
      parent = resolved.parent;
      name = resolved.name;

      const response = await fetchFn(msg.url, {
        headers: msg.headers || undefined,
        credentials: msg.credentials || 'same-origin',
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        const status = response ? response.status : 0;
        throw new Error(`HTTP ${status} downloading ${segments.join('/')}`);
      }
      if (controller.signal.aborted) {
        const abortErr = new Error('Download aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const contentLength = Number(response.headers?.get?.('content-length'));
      const total = Number.isFinite(msg.expectedBytes) && msg.expectedBytes > 0
        ? msg.expectedBytes
        : (Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0);

      const fileHandle = await parent.getFileHandle(name, { create: true });
      createdFile = true;
      handle = await fileHandle.createSyncAccessHandle();
      await handle.truncate(0);

      let loaded = 0;
      let lastProgressAt = -Infinity;
      const emitProgress = (force = false) => {
        const t = now();
        if (!force && t - lastProgressAt < progressIntervalMs) return;
        lastProgressAt = t;
        post({
          type: 'progress',
          id: msg.id,
          path: segments.join('/'),
          loaded,
          total,
        });
      };

      const writeChunk = async (chunk) => {
        let offset = 0;
        while (offset < chunk.byteLength) {
          if (controller.signal.aborted) {
            const abortErr = new Error('Download aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const slice = offset === 0 ? chunk : chunk.subarray(offset);
          const n = await handle.write(slice, { at: loaded });
          if (!Number.isFinite(n) || n <= 0) throw new Error('OPFS sync write made no progress');
          loaded += n;
          offset += n;
        }
        emitProgress(false);
      };

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        try {
          for (;;) {
            if (controller.signal.aborted) {
              await reader.cancel().catch(() => {});
              const abortErr = new Error('Download aborted');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            const step = await reader.read();
            if (step.done) break;
            if (step.value && step.value.byteLength > 0) {
              await writeChunk(toUint8Array(step.value));
            }
          }
        } finally {
          reader.releaseLock?.();
        }
      } else {
        const buf = await response.arrayBuffer();
        if (buf.byteLength > 0) await writeChunk(new Uint8Array(buf));
      }

      if (Number.isFinite(msg.expectedBytes) && msg.expectedBytes >= 0 && loaded !== msg.expectedBytes) {
        throw new Error(`Size mismatch for ${segments.join('/')}: got ${loaded}, expected ${msg.expectedBytes}`);
      }

      await handle.flush();
      await handle.close();
      handle = null;
      emitProgress(true);
      return { result: { path: segments.join('/'), bytes: loaded, total: total || loaded } };
    } catch (err) {
      await safeClose(handle);
      if (createdFile) await safeUnlink(parent, name);
      if (isAbortError(err, controller)) {
        const abortErr = new Error('Download aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw err;
    } finally {
      activeAborts.delete(msg.id);
    }
  }

  async function handleRead(msg) {
    const segments = normalizeOpfsPath(msg.path);
    const root = await rootDir();
    const { parent, name } = await resolveParent(root, segments, false);
    const fileHandle = await parent.getFileHandle(name, { create: false });
    let handle = null;
    try {
      handle = await fileHandle.createSyncAccessHandle();
      const size = await handle.getSize();
      const offset = Math.max(0, Math.min(size, Math.floor(Number(msg.offset) || 0)));
      const remaining = Math.max(0, size - offset);
      const want = msg.length !== undefined && msg.length !== null
        ? Math.max(0, Math.min(remaining, Math.floor(Number(msg.length))))
        : remaining;
      const out = new Uint8Array(want);
      let readBytes = 0;
      while (readBytes < want) {
        const view = out.subarray(readBytes);
        const n = await handle.read(view, { at: offset + readBytes });
        if (!Number.isFinite(n) || n <= 0) break;
        readBytes += n;
      }
      await handle.close();
      handle = null;
      const finalBytes = readBytes === want ? out : out.slice(0, readBytes);
      return {
        result: { path: segments.join('/'), data: finalBytes.buffer, byteLength: finalBytes.byteLength, size },
        transfer: [finalBytes.buffer],
      };
    } finally {
      await safeClose(handle);
    }
  }

  async function handleStat(msg) {
    const segments = normalizeOpfsPath(msg.path);
    const root = await rootDir();
    try {
      const { parent, name } = await resolveParent(root, segments, false);
      const fileHandle = await parent.getFileHandle(name, { create: false });
      let handle = null;
      try {
        handle = await fileHandle.createSyncAccessHandle();
        const size = await handle.getSize();
        await handle.close();
        handle = null;
        return { result: { exists: true, path: segments.join('/'), size } };
      } finally {
        await safeClose(handle);
      }
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        return { result: { exists: false, path: segments.join('/'), size: 0 } };
      }
      throw err;
    }
  }

  async function handleList(msg) {
    const root = await rootDir();
    let dir = root;
    const prefix = [];
    if (typeof msg.dir === 'string' && msg.dir.trim()) {
      const segments = normalizeOpfsPath(msg.dir);
      try {
        for (const seg of segments) {
          dir = await dir.getDirectoryHandle(seg, { create: false });
          prefix.push(seg);
        }
      } catch (err) {
        if (err?.name === 'NotFoundError') return { result: { entries: [] } };
        throw err;
      }
    }
    const entries = [];
    if (typeof dir.entries === 'function') {
      for await (const [entryName, entryHandle] of dir.entries()) {
        const entryPath = prefix.length ? `${prefix.join('/')}/${entryName}` : entryName;
        entries.push({ name: entryName, path: entryPath, kind: entryHandle.kind || 'file' });
      }
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { result: { entries } };
  }

  async function handleRemove(msg) {
    const segments = normalizeOpfsPath(msg.path);
    const root = await rootDir();
    try {
      const { parent, name } = await resolveParent(root, segments, false);
      await parent.removeEntry(name, { recursive: Boolean(msg.recursive) });
      return { result: { removed: true, path: segments.join('/') } };
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        return { result: { removed: false, path: segments.join('/') } };
      }
      throw err;
    }
  }

  async function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'abort') {
      const controller = activeAborts.get(msg.targetId);
      if (controller) controller.abort();
      if (msg.id !== undefined) {
        post({ type: 'reply', id: msg.id, ok: true, result: { aborted: Boolean(controller) } });
      }
      return;
    }

    try {
      let response;
      switch (msg.type) {
        case 'write':
          response = await handleWrite(msg);
          break;
        case 'download':
          response = await handleDownload(msg);
          break;
        case 'read':
          response = await handleRead(msg);
          break;
        case 'stat':
          response = await handleStat(msg);
          break;
        case 'list':
          response = await handleList(msg);
          break;
        case 'remove':
          response = await handleRemove(msg);
          break;
        default:
          throw new Error(`Unknown OPFS worker op: ${String(msg.type)}`);
      }
      post(
        { type: 'reply', id: msg.id, ok: true, result: response.result },
        response.transfer,
      );
    } catch (err) {
      post({
        type: 'reply',
        id: msg.id,
        ok: false,
        aborted: err?.name === 'AbortError',
        error: err instanceof Error ? err.message : String(err),
        errorName: err?.name || 'Error',
      });
    }
  }

  return {
    onMessage,
    get activeCount() { return activeAborts.size; },
  };
}

if (
  typeof globalThis.self !== 'undefined'
  && typeof globalThis.window === 'undefined'
  && typeof globalThis.self.postMessage === 'function'
) {
  const handler = createOpfsWorkerHandler();
  globalThis.self.addEventListener('message', (event) => {
    handler.onMessage(event.data);
  });
}
