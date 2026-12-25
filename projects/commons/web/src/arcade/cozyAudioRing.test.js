import { describe, expect, it, vi } from 'vitest';
import {
  COZY_AUDIO_RING_PROCESSOR,
  RING_HEADER_BYTES,
  createAudioRingBuffer,
  createAudioRingSink,
  createAudioWorkletCore,
  isPowerOfTwo,
  nextPowerOfTwo,
  ringStorageBytes,
  supportsSharedAudioRing,
} from '../../../backend/arcade/game_web/cozy-audio-ring.mjs';

describe('cozy-audio-ring', () => {
  it('enforces power-of-two capacity, validates header geometry, and preserves sample fidelity across wraparound', () => {
    expect(nextPowerOfTwo(100)).toBe(256);
    expect(nextPowerOfTwo(300)).toBe(512);
    expect(nextPowerOfTwo(1024)).toBe(1024);
    expect(isPowerOfTwo(512)).toBe(true);
    expect(isPowerOfTwo(500)).toBe(false);
    expect(ringStorageBytes(300, 2)).toBe(RING_HEADER_BYTES + 512 * 2 * 4);

    // Stereo SAB ring with 512-frame capacity: exercise > 10 full wraparounds with odd prime chunk sizes.
    const producer = createAudioRingBuffer({ capacityFrames: 300, channels: 2, shared: true });
    expect(producer.shared).toBe(true);
    expect(producer.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(producer.capacityFrames).toBe(512);
    expect(producer.channels).toBe(2);

    // Consumer attaches to the exact same SharedArrayBuffer.
    const consumer = createAudioRingBuffer({ buffer: producer.buffer });
    expect(consumer.shared).toBe(true);
    expect(consumer.capacityFrames).toBe(512);
    expect(consumer.channels).toBe(2);

    const outL = new Float32Array(131);
    const outR = new Float32Array(131);
    let nextWriteSeq = 0;
    let nextReadSeq = 0;

    for (let round = 0; round < 60; round += 1) {
      const writeFrames = (round % 2 === 0) ? 97 : 131;
      const interleaved = new Float32Array(writeFrames * 2);
      for (let f = 0; f < writeFrames; f += 1) {
        interleaved[f * 2] = (nextWriteSeq + f) * 0.001;
        interleaved[f * 2 + 1] = -(nextWriteSeq + f) * 0.001;
      }
      const written = producer.writeInterleaved(interleaved, writeFrames);
      expect(written).toBe(writeFrames);
      nextWriteSeq += written;

      const readFrames = (round % 2 === 0) ? 131 : 97;
      const toRead = Math.min(readFrames, consumer.availableReadFrames());
      const got = consumer.readPlanar([outL, outR], toRead);
      expect(got).toBe(toRead);
      for (let f = 0; f < got; f += 1) {
        expect(outL[f]).toBeCloseTo((nextReadSeq + f) * 0.001, 5);
        expect(outR[f]).toBeCloseTo(-(nextReadSeq + f) * 0.001, 5);
      }
      nextReadSeq += got;
    }

    // Drain remaining frames via readInterleaved.
    const remaining = consumer.availableReadFrames();
    const drained = new Float32Array(remaining * 2);
    expect(consumer.readInterleaved(drained, remaining)).toBe(remaining);
    for (let f = 0; f < remaining; f += 1) {
      expect(drained[f * 2]).toBeCloseTo((nextReadSeq + f) * 0.001, 5);
      expect(drained[f * 2 + 1]).toBeCloseTo(-(nextReadSeq + f) * 0.001, 5);
    }
    expect(consumer.availableReadFrames()).toBe(0);
    expect(producer.availableWriteFrames()).toBe(512);
    expect(producer.droppedFrames).toBe(0);

    // Verify 32-bit unsigned counter wraparound across 0xFFFFFFFF -> 0 preserves exact samples.
    const ctrl = new Uint32Array(producer.buffer, 0, 8);
    Atomics.store(ctrl, 0, 0xffffffc0);
    Atomics.store(ctrl, 1, 0xffffffc0);
    const wrapIn = new Float32Array(128 * 2);
    for (let i = 0; i < 128; i += 1) {
      wrapIn[i * 2] = i + 1;
      wrapIn[i * 2 + 1] = -(i + 1);
    }
    expect(producer.writeInterleaved(wrapIn, 128)).toBe(128);
    expect(consumer.availableReadFrames()).toBe(128);
    const wrapL = new Float32Array(128);
    const wrapR = new Float32Array(128);
    expect(consumer.readPlanar([wrapL, wrapR], 128)).toBe(128);
    expect(wrapL[0]).toBe(1);
    expect(wrapL[127]).toBe(128);
    expect(wrapR[127]).toBe(-128);
    expect(consumer.availableReadFrames()).toBe(0);
  });

  it('supports configurable channel counts (mono, quad) and tracks dropped frames when full', () => {
    const quad = createAudioRingBuffer({ capacityFrames: 256, channels: 4, shared: true });
    expect(quad.channels).toBe(4);
    expect(quad.capacityFrames).toBe(256);

    const ch0 = new Float32Array(200).fill(0.1);
    const ch1 = new Float32Array(200).fill(0.2);
    const ch2 = new Float32Array(200).fill(0.3);
    const ch3 = new Float32Array(200).fill(0.4);
    expect(quad.writePlanar([ch0, ch1, ch2, ch3], 200)).toBe(200);
    // Only 56 frames free -> writes 56, drops 144.
    expect(quad.writePlanar([ch0, ch1, ch2, ch3], 200)).toBe(56);
    expect(quad.droppedFrames).toBe(144);
    expect(quad.availableReadFrames()).toBe(256);

    const outs = [new Float32Array(256), new Float32Array(256), new Float32Array(256), new Float32Array(256)];
    expect(quad.readPlanar(outs, 256)).toBe(256);
    expect(outs[0][0]).toBeCloseTo(0.1, 5);
    expect(outs[1][127]).toBeCloseTo(0.2, 5);
    expect(outs[2][255]).toBeCloseTo(0.3, 5);
    expect(outs[3][255]).toBeCloseTo(0.4, 5);

    // Invalid buffer magic or truncated buffer throws cleanly.
    const badBuf = new ArrayBuffer(RING_HEADER_BYTES + 16);
    expect(() => createAudioRingBuffer({ buffer: badBuf })).toThrow(/Invalid AudioRingBuffer header magic/);
  });

  it('handles pre-buffering, fade-in/out, atomic underrun counting, and zero allocations in processBlock()', () => {
    // 1024 frames @ 48 kHz, 25% prebuffer = 256 frames, 5 ms fade = 240 samples
    const producer = createAudioRingBuffer({ capacityFrames: 1024, channels: 2, shared: true });
    const core = createAudioWorkletCore({
      sab: producer.buffer,
      sampleRate: 48000,
      channels: 2,
      prebufferRatio: 0.25,
      fadeMs: 5,
    });
    expect(core.mode).toBe('sab');
    expect(core.prebufferFrames).toBe(256);
    expect(core.fadeSamples).toBe(240);

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    const outputs = [outL, outR];

    // Below prebuffer (200 frames): stays buffering and outputs silence.
    producer.writeInterleaved(new Float32Array(200 * 2).fill(0.8));
    core.processBlock(outputs);
    expect(core.state).toBe('buffering');
    expect(outL.every((v) => v === 0)).toBe(true);

    // Cross prebuffer (+200 frames -> 400 frames): starts playing with 240-sample fade-in.
    producer.writeInterleaved(new Float32Array(200 * 2).fill(0.8));

    // Prove ZERO TypedArray/ArrayBuffer allocations during processBlock() across play, steady-state, and underrun!
    const OrigFloat32 = globalThis.Float32Array;
    const OrigUint32 = globalThis.Uint32Array;
    const OrigArrayBuffer = globalThis.ArrayBuffer;
    let allocs = 0;
    const TrackedFloat32 = new Proxy(OrigFloat32, {
      construct(target, args) { allocs += 1; return new target(...args); },
    });
    const TrackedUint32 = new Proxy(OrigUint32, {
      construct(target, args) { allocs += 1; return new target(...args); },
    });
    const TrackedArrayBuffer = new Proxy(OrigArrayBuffer, {
      construct(target, args) { allocs += 1; return new target(...args); },
    });

    try {
      vi.stubGlobal('Float32Array', TrackedFloat32);
      vi.stubGlobal('Uint32Array', TrackedUint32);
      vi.stubGlobal('ArrayBuffer', TrackedArrayBuffer);

      // Quantum 1 (frames 0..127): fade-in ramp from 1/240 to 128/240.
      core.processBlock(outputs);
      expect(core.state).toBe('playing');
      expect(outL[0]).toBeCloseTo(0.8 * (1 / 240), 5);
      expect(outL[127]).toBeCloseTo(0.8 * (128 / 240), 5);

      // Quantum 2 (frames 128..255): finishes fade-in at index 111 (240th sample), steady 0.8 thereafter.
      core.processBlock(outputs);
      expect(outL[111]).toBeCloseTo(0.8, 5);
      expect(outL[127]).toBeCloseTo(0.8, 5);

      // Quantum 3 (frames 256..383): steady 0.8 (only 16 frames left in ring!).
      core.processBlock(outputs);
      expect(outL[127]).toBeCloseTo(0.8, 5);

      // Quantum 4: only 16 frames left -> underrun! Atomic underrun count visible to producer too.
      core.processBlock(outputs);
      expect(core.underruns).toBe(1);
      expect(producer.underruns).toBe(1);
      expect(core.state).toBe('fading_out');
      expect(outL[15]).toBeCloseTo(0.8, 5);
      expect(outL[16]).toBeLessThan(0.8);

      // Finish fade-out and return to buffering.
      core.processBlock(outputs);
      core.processBlock(outputs);
      expect(core.state).toBe('buffering');
      expect(outL[127]).toBe(0);

      expect(allocs).toBe(0);
    } finally {
      vi.stubGlobal('Float32Array', OrigFloat32);
      vi.stubGlobal('Uint32Array', OrigUint32);
      vi.stubGlobal('ArrayBuffer', OrigArrayBuffer);
    }
  });

  it('gracefully falls back to MessagePort when SharedArrayBuffer or crossOriginIsolated is unavailable', async () => {
    expect(supportsSharedAudioRing({ SharedArrayBuffer, Atomics, crossOriginIsolated: true })).toBe(true);
    expect(supportsSharedAudioRing({ SharedArrayBuffer, Atomics, crossOriginIsolated: false })).toBe(false);
    expect(supportsSharedAudioRing({ SharedArrayBuffer: undefined, Atomics, crossOriginIsolated: true })).toBe(false);

    const posted = [];
    class FakeWorkletNode {
      constructor(_ctx, name, opts) {
        this.name = name;
        this.options = opts;
        this.port = {
          postMessage: vi.fn((msg, transfer) => posted.push({ msg, transfer })),
          onmessage: null,
        };
      }
      connect = vi.fn();
      disconnect = vi.fn();
    }
    const fakeCtx = {
      sampleRate: 48000,
      state: 'suspended',
      destination: {},
      audioWorklet: { addModule: vi.fn(async () => {}) },
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };

    // Simulate non-COI browser: crossOriginIsolated === false
    const sink = createAudioRingSink({
      audioContext: fakeCtx,
      AudioWorkletNodeCtor: FakeWorkletNode,
      globalObj: { SharedArrayBuffer, Atomics, crossOriginIsolated: false },
      capacityFrames: 512,
      channels: 2,
    });
    expect(sink.mode).toBe('fallback');
    expect(sink.ring).toBeNull();

    // Push before start drops cleanly without throwing.
    expect(sink.pushInterleaved(new Float32Array([0.1, 0.2]))).toBe(0);
    expect(sink.stats().droppedFrames).toBe(1);

    await sink.start();
    expect(fakeCtx.audioWorklet.addModule).toHaveBeenCalledTimes(1);
    expect(fakeCtx.resume).toHaveBeenCalledTimes(1);

    const pcm16 = new Int16Array([16384, -16384, 8192, -8192]);
    expect(sink.pushInt16(pcm16)).toBe(2);
    expect(posted[0].msg.type).toBe('pcm');
    expect(posted[0].transfer).toHaveLength(1);
    const decoded = new Float32Array(posted[0].msg.samples);
    expect(decoded[0]).toBeCloseTo(0.5, 4);
    expect(decoded[1]).toBeCloseTo(-0.5, 4);

    // Feed transferred samples into fallback worklet core and verify playback + underrun reporting.
    const fallbackCore = createAudioWorkletCore({
      sab: null,
      sampleRate: 48000,
      channels: 2,
      capacityFrames: 512,
      prebufferFrames: 128,
      fadeMs: 0,
    });
    expect(fallbackCore.mode).toBe('fallback');
    fallbackCore.pushPortSamples(new Float32Array(128 * 2).fill(0.25));
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    fallbackCore.processBlock([outL, outR]);
    expect(fallbackCore.state).toBe('playing');
    expect(outL[0]).toBeCloseTo(0.25, 5);
    expect(outR[127]).toBeCloseTo(0.25, 5);

    // Next quantum triggers underrun on fallback path too.
    fallbackCore.processBlock([outL, outR]);
    expect(fallbackCore.underruns).toBe(1);

    // Control messages work cleanly in fallback mode.
    sink.pause();
    sink.resume();
    sink.clear();
    expect(posted.map((p) => p.msg.type)).toEqual(['pcm', 'pause', 'pause', 'clear']);
    await sink.destroy();
  });

  it('auto-registers AudioWorkletProcessor when AudioWorkletGlobalScope APIs exist', async () => {
    const registered = new Map();
    const origProc = globalThis.AudioWorkletProcessor;
    const origReg = globalThis.registerProcessor;
    const origRate = globalThis.sampleRate;

    class MockWorkletProcessor {
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: vi.fn(),
        };
      }
    }

    try {
      vi.stubGlobal('AudioWorkletProcessor', MockWorkletProcessor);
      vi.stubGlobal('registerProcessor', (name, ctor) => registered.set(name, ctor));
      vi.stubGlobal('sampleRate', 48000);

      // Re-import module with a cache-busting query so top-level registration runs.
      await import('../../../backend/arcade/game_web/cozy-audio-ring.mjs?worklet-test=1');
      const ProcessorCtor = registered.get(COZY_AUDIO_RING_PROCESSOR);
      expect(ProcessorCtor).toBeTypeOf('function');

      const ring = createAudioRingBuffer({ capacityFrames: 512, channels: 2, shared: true });
      ring.writeInterleaved(new Float32Array(256 * 2).fill(0.4));
      const proc = new ProcessorCtor({
        processorOptions: { sab: ring.buffer, channels: 2, prebufferFrames: 128, fadeMs: 0 },
      });

      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      expect(proc.process([], [[outL, outR]])).toBe(true);
      expect(outL[0]).toBeCloseTo(0.4, 5);
      // SAB mode never posts underrun messages during process()
      proc.process([], [[outL, outR]]);
      proc.process([], [[outL, outR]]);
      expect(ring.underruns).toBe(1);
      expect(proc.port.postMessage).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('AudioWorkletProcessor', origProc);
      vi.stubGlobal('registerProcessor', origReg);
      vi.stubGlobal('sampleRate', origRate);
    }
  });
});
