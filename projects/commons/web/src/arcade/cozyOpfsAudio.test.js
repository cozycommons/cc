import { describe, expect, it, vi } from 'vitest';
import {
  PROGRESS_INTERVAL_MS,
  createOpfsWorkerHandler,
  normalizeOpfsPath,
} from '../../../backend/arcade/game_web/cozy-opfs-worker.mjs';
import { createOpfsClient, isOpfsSupported } from '../../../backend/arcade/game_web/cozy-opfs.mjs';
import {
  DEFAULT_BLOCK_BYTES,
  DEFAULT_QUOTA_FLOOR_BYTES,
  createBlockCache,
  hasBlockBit,
  setBlockBit,
} from '../../../backend/arcade/game_web/cozy-block-cache.mjs';
import {
  AudioReader,
  AudioWriter,
  RingBuffer,
  deinterleave,
  interleave,
} from '../../../backend/arcade/game_web/vendor/ringbuf.mjs';
import {
  createCozyAudioCore,
} from '../../../backend/arcade/game_web/cozy-audio-worklet.mjs';
import {
  createCozyAudio,
  supportsSharedAudio,
} from '../../../backend/arcade/game_web/cozy-audio.mjs';

function makeNotFound(name) {
  const err = new Error(`Not found: ${name}`);
  err.name = 'NotFoundError';
  return err;
}

// In-memory OPFS mock supporting both synchronous (Chrome/Firefox/Safari 16.4+)
// and asynchronous (Safari 15.2-16.3) FileSystemSyncAccessHandle implementations.
// Deliberately omits createWritable() so any accidental .crswap usage fails immediately.
function makeMemoryOpfs({ asyncHandles = false, hooks = {} } = {}) {
  function makeDir(name) {
    const dirs = new Map();
    const files = new Map();

    const dir = {
      kind: 'directory',
      name,
      _files: files,
      _dirs: dirs,
      async getDirectoryHandle(childName, { create = false } = {}) {
        if (!dirs.has(childName)) {
          if (!create) throw makeNotFound(childName);
          dirs.set(childName, makeDir(childName));
        }
        return dirs.get(childName);
      },
      async getFileHandle(childName, { create = false } = {}) {
        if (!files.has(childName)) {
          if (!create) throw makeNotFound(childName);
          files.set(childName, { data: new Uint8Array(0), flushes: 0 });
        }
        const record = files.get(childName);
        return {
          kind: 'file',
          name: childName,
          async createSyncAccessHandle() {
            let closed = false;
            const wrap = (val) => (asyncHandles ? Promise.resolve(val) : val);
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
                if (hooks.onWrite) hooks.onWrite(childName, at, src.byteLength);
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
                const available = Math.max(0, record.data.byteLength - at);
                const count = Math.min(dst.byteLength, available);
                dst.set(record.data.subarray(at, at + count), 0);
                return wrap(count);
              },
              flush() {
                if (closed) throw new Error('handle closed');
                if (hooks.onFlush) hooks.onFlush(childName, record);
                record.flushes += 1;
                return wrap(undefined);
              },
              close() {
                closed = true;
                return wrap(undefined);
              },
            };
          },
        };
      },
      async removeEntry(childName) {
        if (files.has(childName)) {
          files.delete(childName);
          return;
        }
        if (dirs.has(childName)) {
          dirs.delete(childName);
          return;
        }
        throw makeNotFound(childName);
      },
      async *entries() {
        for (const [k, v] of dirs.entries()) yield [k, v];
        for (const [k] of files.entries()) yield [k, { kind: 'file', name: k }];
      },
    };
    return dir;
  }

  return makeDir('');
}

function makeInlineWorkerCtor(handlerFactory) {
  return class InlineWorker {
    constructor() {
      this._listeners = { message: new Set(), error: new Set() };
      this._handler = handlerFactory((msg) => {
        for (const fn of this._listeners.message) fn({ data: msg });
      });
    }
    addEventListener(type, fn) {
      this._listeners[type]?.add(fn);
    }
    postMessage(msg) {
      queueMicrotask(() => {
        this._handler.onMessage(msg);
      });
    }
    terminate() {
      this._listeners.message.clear();
      this._listeners.error.clear();
    }
  };
}

describe('cozy-opfs-worker and cozy-opfs client', () => {
  it('validates OPFS paths and writes/reads/lists/removes via SyncAccessHandle (Safari 15.2 async-safe)', async () => {
    expect(normalizeOpfsPath('/maps/bloodgulch.map')).toEqual(['maps', 'bloodgulch.map']);
    expect(() => normalizeOpfsPath('../escape.bin')).toThrow();
    expect(() => normalizeOpfsPath('')).toThrow();
    expect(isOpfsSupported({ storage: { getDirectory: () => {} } }, function FakeWorker() {})).toBe(true);
    expect(isOpfsSupported({}, undefined)).toBe(false);

    const root = makeMemoryOpfs({ asyncHandles: true });
    const WorkerCtor = makeInlineWorkerCtor((post) => createOpfsWorkerHandler({ getRoot: () => root, post }));
    const client = createOpfsClient({ WorkerCtor, namespace: 'halo-ce' });

    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const written = await client.write('maps/test.map', payload);
    expect(written).toEqual({ path: 'halo-ce/maps/test.map', bytes: 8 });

    const st = await client.stat('maps/test.map');
    expect(st).toEqual({ exists: true, path: 'halo-ce/maps/test.map', size: 8 });

    const slice = await client.read('maps/test.map', { offset: 2, length: 4 });
    expect(Array.from(slice)).toEqual([3, 4, 5, 6]);

    const listing = await client.list('maps');
    expect(listing.entries).toEqual([{ name: 'test.map', path: 'halo-ce/maps/test.map', kind: 'file' }]);

    await client.remove('maps/test.map');
    expect((await client.stat('maps/test.map')).exists).toBe(false);
    client.terminate();
  });

  it('throttles download progress to 10 Hz, aborts atomically, and unlinks partial files on abort or error', async () => {
    const root = makeMemoryOpfs();
    let clock = 1000;
    const chunks = [
      new Uint8Array(100).fill(1),
      new Uint8Array(100).fill(2),
      new Uint8Array(100).fill(3),
      new Uint8Array(100).fill(4),
    ];

    const fetchSuccess = vi.fn(async () => {
      let idx = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-length' ? '400' : null) },
        body: {
          getReader() {
            return {
              async read() {
                if (idx >= chunks.length) return { done: true, value: undefined };
                // First two chunks arrive within 20 ms (throttled), third after 120 ms (emits), fourth within 20 ms (final forced emit)
                if (idx === 1) clock += 20;
                if (idx === 2) clock += PROGRESS_INTERVAL_MS + 20;
                if (idx === 3) clock += 20;
                const value = chunks[idx];
                idx += 1;
                return { done: false, value };
              },
              async cancel() {},
              releaseLock() {},
            };
          },
        },
      };
    });

    const WorkerCtor = makeInlineWorkerCtor((post) => createOpfsWorkerHandler({
      getRoot: () => root,
      fetchFn: fetchSuccess,
      now: () => clock,
      post,
    }));
    const client = createOpfsClient({ WorkerCtor });

    const events = [];
    const done = await client.download('paks/core.pak', 'https://example.test/core.pak', {
      expectedBytes: 400,
      onProgress: (ev) => events.push(ev),
    });
    expect(done).toEqual({ path: 'paks/core.pak', bytes: 400, total: 400 });
    expect(events.map((e) => e.loaded)).toEqual([100, 300, 400]);

    // Abort mid-download: partial file must be cleanly unlinked
    let releaseSecondRead;
    const fetchAbortable = vi.fn(async () => {
      let step = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => '200' },
        body: {
          getReader() {
            return {
              async read() {
                step += 1;
                if (step === 1) return { done: false, value: new Uint8Array(64).fill(9) };
                await new Promise((resolve) => { releaseSecondRead = resolve; });
                return { done: false, value: new Uint8Array(64).fill(9) };
              },
              async cancel() {
                releaseSecondRead?.();
              },
              releaseLock() {},
            };
          },
        },
      };
    });

    const AbortWorkerCtor = makeInlineWorkerCtor((post) => createOpfsWorkerHandler({
      getRoot: () => root,
      fetchFn: fetchAbortable,
      post,
    }));
    const abortClient = createOpfsClient({ WorkerCtor: AbortWorkerCtor });
    const ac = new AbortController();
    const pending = abortClient.download('paks/partial.pak', 'https://example.test/partial.pak', {
      signal: ac.signal,
      onProgress: () => {
        ac.abort();
        releaseSecondRead?.();
      },
    });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect((await abortClient.stat('paks/partial.pak')).exists).toBe(false);

    // Size mismatch error also unlinks partial file
    const mismatchWorker = makeInlineWorkerCtor((post) => createOpfsWorkerHandler({
      getRoot: () => root,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '50' },
        async arrayBuffer() { return new Uint8Array(50).buffer; },
      }),
      post,
    }));
    const mismatchClient = createOpfsClient({ WorkerCtor: mismatchWorker });
    await expect(
      mismatchClient.download('paks/bad.pak', 'https://example.test/bad.pak', { expectedBytes: 100 }),
    ).rejects.toThrow(/Size mismatch/);
    expect((await mismatchClient.stat('paks/bad.pak')).exists).toBe(false);

    client.terminate();
    abortClient.terminate();
    mismatchClient.terminate();
  });
});

describe('cozy-block-cache (4 MiB sparse OPFS block cache)', () => {
  it('defaults to 4 MiB blocks and 1 GiB quota floor, caches blocks persistently, and does 1-block sequential read-ahead', async () => {
    expect(DEFAULT_BLOCK_BYTES).toBe(4 * 1024 * 1024);
    expect(DEFAULT_QUOTA_FLOOR_BYTES).toBe(1024 * 1024 * 1024);

    const bits = new Uint8Array(2);
    expect(hasBlockBit(bits, 10)).toBe(false);
    setBlockBit(bits, 10);
    expect(hasBlockBit(bits, 10)).toBe(true);

    const blockSize = 4096;
    const fileSize = blockSize * 5;
    const remote = new Uint8Array(fileSize);
    for (let i = 0; i < fileSize; i += 1) remote[i] = (i * 31) & 0xff;

    const dir = makeMemoryOpfs();
    const fetchedRanges = [];
    const fetchRange = vi.fn(async (start, end) => {
      fetchedRanges.push([start, end]);
      return remote.slice(start, end + 1);
    });

    const cache = createBlockCache({
      dir,
      blockSize,
      quotaFloorBytes: 1024,
      estimateStorage: async () => ({ quota: 100 * 1024 * 1024, usage: 0 }),
    });

    const file = await cache.open('images.pak', { fileSize, fetchRange });
    // Single read of block 0 must NOT prefetch block 1 (random access protection)
    const b0 = await file.read(0, 128);
    await file.waitPrefetches();
    expect(Array.from(b0)).toEqual(Array.from(remote.subarray(0, 128)));
    expect(file.hasBlock(0)).toBe(true);
    expect(file.hasBlock(1)).toBe(false);
    expect(fetchedRanges).toEqual([[0, 4095]]);

    // Sequential read of block 1 triggers 1-block read-ahead of block 2 (and NOT block 3)
    const b1 = await file.read(blockSize, 128);
    await file.waitPrefetches();
    expect(Array.from(b1)).toEqual(Array.from(remote.subarray(blockSize, blockSize + 128)));
    expect(file.hasBlock(1)).toBe(true);
    expect(file.hasBlock(2)).toBe(true);
    expect(file.hasBlock(3)).toBe(false);
    expect(file.stats().prefetches).toBe(1);

    // Re-reading block 2 is a cache hit with zero extra network fetch for block 2
    const callsBefore = fetchRange.mock.calls.length;
    const b2 = await file.read(blockSize * 2, 256);
    await file.waitPrefetches();
    expect(Array.from(b2)).toEqual(Array.from(remote.subarray(blockSize * 2, blockSize * 2 + 256)));
    // Only block 3 was prefetched by the sequential step into block 2
    expect(fetchRange.mock.calls.length).toBe(callsBefore + 1);
    expect(file.hasBlock(3)).toBe(true);
    await file.close();

    // Reopening from persisted <key>.bin + <key>.idx serves cached blocks with zero fetches
    const fetchAfterReopen = vi.fn(async () => {
      throw new Error('should not fetch cached block');
    });
    const reopened = await cache.open('images.pak', { fileSize, fetchRange: fetchAfterReopen });
    expect(reopened.hasBlock(0)).toBe(true);
    expect(reopened.hasBlock(1)).toBe(true);
    expect(reopened.hasBlock(2)).toBe(true);
    const check = await reopened.read(10, 64);
    expect(Array.from(check)).toEqual(Array.from(remote.subarray(10, 74)));
    expect(fetchAfterReopen).not.toHaveBeenCalled();
    await reopened.close();
  });

  it('enforces crash-safe flush-before-bit-flip ordering and evicts LRU entries below the 1 GiB quota floor', async () => {
    const blockSize = 4096;
    const events = [];
    let failNextBinFlush = false;
    const dir = makeMemoryOpfs({
      hooks: {
        onWrite(name) {
          events.push(`write:${name}`);
        },
        onFlush(name) {
          events.push(`flush:${name}`);
          if (failNextBinFlush && name.endsWith('.bin')) {
            failNextBinFlush = false;
            throw new Error('simulated power loss during .bin flush');
          }
        },
      },
    });

    const cache = createBlockCache({
      dir,
      blockSize,
      quotaFloorBytes: 0,
      estimateStorage: async () => null,
    });
    const file = await cache.open('crash.pak', {
      fileSize: blockSize * 2,
      fetchRange: async (s, e) => new Uint8Array(e - s + 1).fill(7),
    });
    events.length = 0;

    // Simulate crash during .bin flush: bit 0 must remain 0 in .idx!
    failNextBinFlush = true;
    await expect(file.read(0, 64)).rejects.toThrow(/simulated power loss/);
    expect(file.hasBlock(0)).toBe(false);
    expect(events).toEqual(['write:crash.pak.bin', 'flush:crash.pak.bin']);

    // Retry succeeds with strict order: write .bin -> flush .bin -> write .idx -> flush .idx
    events.length = 0;
    const data = await file.read(0, 4);
    expect(Array.from(data)).toEqual([7, 7, 7, 7]);
    expect(file.hasBlock(0)).toBe(true);
    expect(events.slice(0, 4)).toEqual([
      'write:crash.pak.bin',
      'flush:crash.pak.bin',
      'write:crash.pak.idx',
      'flush:crash.pak.idx',
    ]);
    await file.close();

    // LRU eviction under 1 GiB quota floor
    let clock = 1000;
    const GiB = DEFAULT_QUOTA_FLOOR_BYTES;
    const lruDir = makeMemoryOpfs();
    let fakeUsage = GiB * 1;
    const lruCache = createBlockCache({
      dir: lruDir,
      blockSize,
      quotaFloorBytes: GiB,
      estimateStorage: async () => ({ quota: GiB * 2, usage: fakeUsage }),
      now: () => {
        clock += 100;
        return clock;
      },
    });

    const oldFile = await lruCache.open('old.pak', {
      fileSize: blockSize,
      fetchRange: async () => new Uint8Array(blockSize).fill(1),
    });
    await oldFile.read(0, 16);
    await oldFile.close();

    // Push usage so free space (quota - usage) drops below the 1 GiB floor
    fakeUsage = GiB + 512 * 1024;
    const newFile = await lruCache.open('new.pak', {
      fileSize: blockSize,
      fetchRange: async () => new Uint8Array(blockSize).fill(2),
    });
    await newFile.read(0, 16);
    await newFile.close();

    const entries = await lruCache.listLru();
    expect(entries.map((e) => e.key)).toEqual(['new.pak']);
    expect(lruDir._files.has('old.pak.bin')).toBe(false);
    expect(lruDir._files.has('old.pak.idx')).toBe(false);
    expect(lruCache.stats().evictions).toBe(1);
  });
});

describe('vendored ringbuf.js, cozy-audio-worklet, and cozy-audio', () => {
  it('supports vendored RingBuffer, AudioWriter/AudioReader, interleave, and deinterleave', () => {
    const sab = RingBuffer.getStorageForCapacity(256, Float32Array);
    const rb = new RingBuffer(sab, Float32Array);
    const writer = new AudioWriter(rb);
    const reader = new AudioReader(rb);

    const left = new Float32Array(128).fill(0.25);
    const right = new Float32Array(128).fill(-0.5);
    const interleaved = new Float32Array(256);
    interleave([left, right], interleaved);
    expect(writer.enqueue(interleaved)).toBe(256);

    const popped = new Float32Array(256);
    expect(reader.dequeue(popped)).toBe(256);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    deinterleave(popped, [outL, outR]);
    expect(outL[0]).toBeCloseTo(0.25);
    expect(outR[127]).toBeCloseTo(-0.5);
  });

  it('enforces 45% pre-buffer, 5 ms click-free fade-in/out on start and underrun, and works on both SAB and MessagePort paths', async () => {
    // 1024 frames capacity @ 48 kHz -> 45% pre-buffer = 460 frames; 5 ms fade = 240 samples
    const capacityFrames = 1024;
    const channels = 2;
    const sab = RingBuffer.getStorageForCapacity(capacityFrames * channels, Float32Array);
    const writer = new AudioWriter(new RingBuffer(sab, Float32Array));
    const core = createCozyAudioCore({
      sampleRate: 48000,
      channels,
      capacityFrames,
      prebufferRatio: 0.45,
      fadeMs: 5,
      sab,
    });
    expect(core.mode).toBe('sab');
    expect(core.prebufferFrames).toBe(460);
    expect(core.fadeSamples).toBe(240);

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Below 45% threshold (400 frames): stays buffering and outputs pure silence
    writer.enqueue(new Float32Array(400 * channels).fill(0.8));
    core.processBlock([outL, outR]);
    expect(core.state).toBe('buffering');
    expect(outL.every((v) => v === 0)).toBe(true);

    // Cross 45% threshold (+200 frames -> 600 frames): begins playing with 5 ms fade-in
    writer.enqueue(new Float32Array(200 * channels).fill(0.8));
    core.processBlock([outL, outR]);
    expect(core.state).toBe('playing');
    expect(outL[0]).toBeCloseTo(0.8 * (1 / 240), 5);
    expect(outL[127]).toBeCloseTo(0.8 * (128 / 240), 5);

    // Second quantum finishes the 240-sample fade-in and reaches steady 0.8
    core.processBlock([outL, outR]);
    expect(outL[111]).toBeCloseTo(0.8, 5);
    expect(outL[127]).toBeCloseTo(0.8, 5);

    // Drain remaining frames until underrun triggers 5 ms click-free fade-out
    for (let q = 0; q < 5 && core.underruns === 0; q += 1) {
      core.processBlock([outL, outR]);
    }
    expect(core.underruns).toBe(1);
    expect(core.state).toBe('fading_out');
    // Step after fade-out completes returns to 'buffering' and outputs silence
    core.processBlock([outL, outR]);
    core.processBlock([outL, outR]);
    expect(core.state).toBe('buffering');
    expect(outL[127]).toBe(0);

    // MessagePort fallback path through createCozyAudio
    expect(supportsSharedAudio({ SharedArrayBuffer, Atomics, crossOriginIsolated: false })).toBe(false);
    const posted = [];
    class FakeWorkletNode {
      constructor(_ctx, name, opts) {
        this.name = name;
        this.options = opts;
        this.port = {
          postMessage: vi.fn((msg) => posted.push(msg)),
          onmessage: null,
        };
      }
      connect = vi.fn();
      disconnect = vi.fn();
    }
    const fakeCtx = {
      sampleRate: 48000,
      state: 'running',
      destination: {},
      audioWorklet: { addModule: vi.fn(async () => {}) },
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };

    const portAudio = createCozyAudio({
      audioContext: fakeCtx,
      forcePortFallback: true,
      AudioWorkletNodeCtor: FakeWorkletNode,
      bufferMs: 80,
    });
    expect(portAudio.mode).toBe('port');
    await portAudio.start();
    const pcm16 = new Int16Array([16384, -16384, 8192, -8192]);
    expect(portAudio.pushInt16(pcm16)).toBe(4);
    expect(posted[0].type).toBe('pcm');
    const transferred = new Float32Array(posted[0].samples);
    expect(transferred[0]).toBeCloseTo(0.5, 4);
    expect(transferred[1]).toBeCloseTo(-0.5, 4);

    // Feed that same MessagePort buffer into a port-mode core and verify playback
    const portCore = createCozyAudioCore({
      sampleRate: 48000,
      channels: 2,
      capacityFrames: 512,
      prebufferRatio: 0.45,
      fadeMs: 5,
      sab: null,
    });
    expect(portCore.mode).toBe('port');
    portCore.pushPortSamples(new Float32Array(300 * 2).fill(0.5));
    portCore.processBlock([outL, outR]);
    expect(portCore.state).toBe('playing');
    expect(outL[0]).toBeGreaterThan(0);

    portAudio.pause();
    portAudio.resume();
    portAudio.clear();
    await portAudio.destroy();
  });
});
