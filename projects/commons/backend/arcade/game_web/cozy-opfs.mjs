// Main-thread client for cozy-opfs-worker.mjs.
// Runs all OPFS writes/downloads via FileSystemSyncAccessHandle inside a Dedicated Worker (Safari 15.2+ safe, zero .crswap).

export function isOpfsSupported(nav = globalThis.navigator, WorkerCtor = globalThis.Worker) {
  return Boolean(
    typeof WorkerCtor === 'function'
    && nav?.storage
    && typeof nav.storage.getDirectory === 'function',
  );
}

function prefixPath(namespace, path) {
  const cleanNs = typeof namespace === 'string' ? namespace.replace(/^\/+|\/+$/g, '') : '';
  const cleanPath = String(path || '').replace(/^\/+/, '');
  return cleanNs ? `${cleanNs}/${cleanPath}` : cleanPath;
}

export function createOpfsClient({
  workerUrl = new URL('./cozy-opfs-worker.mjs', import.meta.url),
  WorkerCtor = globalThis.Worker,
  namespace = '',
} = {}) {
  if (typeof WorkerCtor !== 'function') {
    throw new Error('Dedicated Worker is not available in this environment');
  }
  const worker = new WorkerCtor(workerUrl, { type: 'module' });
  const pending = new Map();
  let nextId = 1;
  let terminated = false;

  const onMessage = (event) => {
    const msg = event?.data ?? event;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'progress') {
      const entry = pending.get(msg.id);
      if (entry?.onProgress) {
        entry.onProgress({
          path: msg.path,
          loaded: msg.loaded,
          total: msg.total,
        });
      }
      return;
    }
    if (msg.type === 'reply') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      entry.cleanup?.();
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        const err = new Error(msg.error || 'OPFS worker error');
        err.name = msg.aborted ? 'AbortError' : (msg.errorName || 'Error');
        entry.reject(err);
      }
    }
  };

  const onError = (event) => {
    const err = new Error(event?.message || 'OPFS worker crashed');
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.cleanup?.();
      entry.reject(err);
    }
  };

  if (typeof worker.addEventListener === 'function') {
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
  } else {
    worker.onmessage = onMessage;
    worker.onerror = onError;
  }

  function send(payload, { transfer, onProgress, signal } = {}) {
    if (terminated) return Promise.reject(new Error('OPFS client has been terminated'));
    if (signal?.aborted) {
      const err = new Error('OPFS operation aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      let cleanup = null;
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          worker.postMessage({ type: 'abort', targetId: id });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      pending.set(id, { resolve, reject, onProgress, cleanup });
      const msg = { ...payload, id };
      if (transfer && transfer.length) {
        worker.postMessage(msg, transfer);
      } else {
        worker.postMessage(msg);
      }
    });
  }

  async function write(path, data, { transfer = false, signal } = {}) {
    let buffer;
    if (data instanceof Uint8Array) {
      buffer = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
        ? data.buffer
        : data.slice().buffer;
    } else if (data instanceof ArrayBuffer) {
      buffer = data;
    } else if (ArrayBuffer.isView(data)) {
      buffer = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
    } else {
      throw new TypeError('write() expects a Uint8Array, TypedArray, or ArrayBuffer');
    }
    return send(
      { type: 'write', path: prefixPath(namespace, path), data: buffer },
      { transfer: transfer ? [buffer] : undefined, signal },
    );
  }

  function download(path, url, { headers, credentials, expectedBytes, onProgress, signal } = {}) {
    return send(
      {
        type: 'download',
        path: prefixPath(namespace, path),
        url,
        headers,
        credentials,
        expectedBytes,
      },
      { onProgress, signal },
    );
  }

  async function read(path, { offset = 0, length = null } = {}) {
    const res = await send({
      type: 'read',
      path: prefixPath(namespace, path),
      offset,
      length,
    });
    return new Uint8Array(res.data);
  }

  function stat(path) {
    return send({ type: 'stat', path: prefixPath(namespace, path) });
  }

  function list(dir = '') {
    return send({ type: 'list', dir: dir ? prefixPath(namespace, dir) : namespace });
  }

  function remove(path, { recursive = false } = {}) {
    return send({ type: 'remove', path: prefixPath(namespace, path), recursive });
  }

  function terminate() {
    if (terminated) return;
    terminated = true;
    const err = new Error('OPFS client terminated');
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.cleanup?.();
      entry.reject(err);
    }
    worker.terminate?.();
  }

  return {
    write,
    download,
    read,
    stat,
    list,
    remove,
    terminate,
  };
}
