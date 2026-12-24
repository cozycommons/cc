// Main-thread zero-crackle audio sink for Cozy Arcade games.
// Pairs with cozy-audio-worklet.mjs + vendored padenot/ringbuf.js (MPL-2.0):
//   - SAB fast path (wait-free AudioWriter over SharedArrayBuffer when crossOriginIsolated)
//   - Automatic MessagePort fallback when SharedArrayBuffer is unavailable
//   - 45% pre-buffer and 5 ms click-free fade-in/out enforced in the AudioWorkletProcessor

import { AudioWriter, RingBuffer } from './vendor/ringbuf.mjs';

export const DEFAULT_PREBUFFER_RATIO = 0.45;
export const DEFAULT_FADE_MS = 5;
export const DEFAULT_BUFFER_MS = 120;
const PROCESSOR_NAME = 'cozy-audio-processor';
const QUANTUM = 128;

export function supportsSharedAudio(globalObj = globalThis) {
  return Boolean(
    typeof globalObj.SharedArrayBuffer === 'function'
    && typeof globalObj.Atomics === 'object'
    && globalObj.crossOriginIsolated !== false,
  );
}

export function createCozyAudio({
  audioContext = null,
  workletUrl = new URL('./cozy-audio-worklet.mjs', import.meta.url),
  sampleRate = 48000,
  channels = 2,
  bufferMs = DEFAULT_BUFFER_MS,
  prebufferRatio = DEFAULT_PREBUFFER_RATIO,
  fadeMs = DEFAULT_FADE_MS,
  forcePortFallback = false,
  AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext,
  AudioWorkletNodeCtor = globalThis.AudioWorkletNode,
  globalObj = globalThis,
} = {}) {
  const safeChannels = Math.max(1, Math.min(8, Math.floor(channels)));
  const requestedRate = Math.max(8000, Math.floor(sampleRate));
  const rawFrames = Math.round((requestedRate * Math.max(20, bufferMs)) / 1000);
  const capacityFrames = Math.max(QUANTUM * 4, Math.ceil(rawFrames / QUANTUM) * QUANTUM);
  const capacitySamples = capacityFrames * safeChannels;

  const useSab = !forcePortFallback && supportsSharedAudio(globalObj);
  let sab = null;
  let ringbuf = null;
  let writer = null;
  if (useSab) {
    sab = RingBuffer.getStorageForCapacity(capacitySamples, Float32Array);
    ringbuf = new RingBuffer(sab, Float32Array);
    writer = new AudioWriter(ringbuf);
  }

  let ctx = audioContext;
  let ownsContext = false;
  let node = null;
  let started = false;
  let destroyed = false;
  let int16Scratch = new Float32Array(0);
  let pushedFrames = 0;
  let droppedFrames = 0;
  let underruns = 0;

  async function start({ connectTo = null } = {}) {
    if (destroyed) throw new Error('Cozy audio instance has been destroyed');
    if (started) return;
    if (!ctx) {
      if (typeof AudioContextCtor !== 'function') {
        throw new Error('AudioContext is not available in this environment');
      }
      ctx = new AudioContextCtor({ sampleRate: requestedRate, latencyHint: 'interactive' });
      ownsContext = true;
    }
    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      throw new Error('AudioWorklet is not supported in this browser');
    }
    if (typeof AudioWorkletNodeCtor !== 'function') {
      throw new Error('AudioWorkletNode is not available in this environment');
    }
    await ctx.audioWorklet.addModule(String(workletUrl));
    node = new AudioWorkletNodeCtor(ctx, PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [safeChannels],
      processorOptions: {
        sab,
        sampleRate: ctx.sampleRate || requestedRate,
        channels: safeChannels,
        capacityFrames,
        prebufferRatio,
        fadeMs,
      },
    });
    if (node.port) {
      node.port.onmessage = (event) => {
        const msg = event?.data;
        if (msg?.type === 'underrun' && Number.isFinite(msg.count)) {
          underruns = msg.count;
        }
      };
    }
    const target = connectTo || ctx.destination;
    if (target && typeof node.connect === 'function') {
      node.connect(target);
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await ctx.resume().catch(() => {});
    }
    started = true;
  }

  function push(interleavedFloat32) {
    if (destroyed || !interleavedFloat32 || interleavedFloat32.length === 0) return 0;
    const samples = interleavedFloat32 instanceof Float32Array
      ? interleavedFloat32
      : new Float32Array(interleavedFloat32);
    const alignedLen = Math.floor(samples.length / safeChannels) * safeChannels;
    if (alignedLen <= 0) return 0;
    const view = alignedLen === samples.length ? samples : samples.subarray(0, alignedLen);
    const totalFrames = alignedLen / safeChannels;

    if (writer) {
      const written = writer.enqueue(view);
      const writtenFrames = Math.floor(written / safeChannels);
      pushedFrames += writtenFrames;
      droppedFrames += totalFrames - writtenFrames;
      return written;
    }

    if (!node?.port) {
      droppedFrames += totalFrames;
      return 0;
    }
    const copy = new Float32Array(view.length);
    copy.set(view);
    node.port.postMessage({ type: 'pcm', samples: copy.buffer }, [copy.buffer]);
    pushedFrames += totalFrames;
    return alignedLen;
  }

  function pushInt16(interleavedInt16) {
    if (destroyed || !interleavedInt16 || interleavedInt16.length === 0) return 0;
    const len = interleavedInt16.length;
    if (int16Scratch.length < len) {
      int16Scratch = new Float32Array(len);
    }
    for (let i = 0; i < len; i += 1) {
      int16Scratch[i] = interleavedInt16[i] / 32768;
    }
    return push(int16Scratch.subarray(0, len));
  }

  function pause() {
    node?.port?.postMessage({ type: 'pause', paused: true });
  }

  function resume() {
    if (ctx?.state === 'suspended') ctx.resume?.().catch(() => {});
    node?.port?.postMessage({ type: 'pause', paused: false });
  }

  function clear() {
    node?.port?.postMessage({ type: 'clear' });
  }

  async function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      node?.port?.postMessage({ type: 'pause', paused: true });
      node?.disconnect?.();
    } catch { /* ignore */ }
    node = null;
    if (ownsContext && ctx && typeof ctx.close === 'function') {
      await ctx.close().catch(() => {});
    }
    ctx = null;
  }

  return {
    get mode() { return useSab ? 'sab' : 'port'; },
    get started() { return started; },
    get fillRatio() {
      if (!ringbuf) return null;
      return Number((ringbuf.availableRead() / Math.max(1, ringbuf.capacity())).toFixed(3));
    },
    start,
    push,
    pushInt16,
    pause,
    resume,
    clear,
    destroy,
    stats() {
      return {
        mode: useSab ? 'sab' : 'port',
        channels: safeChannels,
        sampleRate: ctx?.sampleRate || requestedRate,
        capacityFrames,
        prebufferRatio,
        fadeMs,
        pushedFrames,
        droppedFrames,
        underruns,
      };
    },
  };
}
