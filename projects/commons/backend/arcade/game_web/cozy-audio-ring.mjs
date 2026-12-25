// Lock-free SPSC SharedArrayBuffer ring buffer and AudioWorklet PCM streamer for Cozy Arcade.
// Zero external dependencies; usable both from the main thread / worker and directly inside
// AudioWorkletGlobalScope via audioWorklet.addModule('/arcade/cozy-audio-ring.mjs').
//
// Design:
//   - Power-of-two frame capacity with bitmask indexing and Uint32 monotonic frame counters
//     coordinated via Atomics.load / Atomics.store (zero modulo division, full capacity usable).
//   - Configurable channel count (1..8, default stereo) and atomic underrun / dropped-frame counters.
//   - Strictly zero allocations inside AudioWorkletProcessor.process() / processBlock().
//   - Graceful MessagePort fallback when SharedArrayBuffer or crossOriginIsolated is unavailable.

export const COZY_AUDIO_RING_PROCESSOR = 'cozy-audio-ring-processor';
export const RING_MAGIC = 0x43415242; // 'CARB'
export const RING_HEADER_WORDS = 8;
export const RING_HEADER_BYTES = RING_HEADER_WORDS * 4;
export const DEFAULT_CAPACITY_FRAMES = 8192;
export const DEFAULT_PREBUFFER_RATIO = 0.25;
export const DEFAULT_FADE_MS = 5;

const MIN_CAPACITY_FRAMES = 256;
const MAX_CAPACITY_FRAMES = 1 << 22;
const RENDER_QUANTUM = 128;

const CTRL_WRITE_FRAME = 0;
const CTRL_READ_FRAME = 1;
const CTRL_UNDERRUNS = 2;
const CTRL_DROPPED_FRAMES = 3;
const CTRL_PAUSED = 4;
const CTRL_CHANNELS = 5;
const CTRL_CAPACITY_FRAMES = 6;
const CTRL_MAGIC = 7;

export function nextPowerOfTwo(value) {
  const clamped = Math.max(MIN_CAPACITY_FRAMES, Math.min(MAX_CAPACITY_FRAMES, Math.floor(Number(value) || 0)));
  let pow = 1;
  while (pow < clamped) pow <<= 1;
  return pow;
}

export function isPowerOfTwo(value) {
  return Number.isInteger(value) && value >= MIN_CAPACITY_FRAMES && (value & (value - 1)) === 0;
}

export function supportsSharedAudioRing(globalObj = globalThis) {
  if (typeof globalObj?.SharedArrayBuffer !== 'function' || typeof globalObj?.Atomics !== 'object') {
    return false;
  }
  if (typeof globalObj.crossOriginIsolated === 'boolean') {
    return globalObj.crossOriginIsolated;
  }
  return true;
}

export function ringStorageBytes(capacityFrames, channels = 2) {
  const safeCap = nextPowerOfTwo(capacityFrames);
  const safeChannels = Math.max(1, Math.min(8, Math.floor(Number(channels) || 2)));
  return RING_HEADER_BYTES + safeCap * safeChannels * Float32Array.BYTES_PER_ELEMENT;
}

export function createAudioRingBuffer({
  buffer = null,
  capacityFrames = DEFAULT_CAPACITY_FRAMES,
  channels = 2,
  shared = true,
  globalObj = globalThis,
} = {}) {
  let backing = buffer;
  let useShared = false;
  let safeCap;
  let safeChannels;

  if (backing) {
    useShared = typeof SharedArrayBuffer === 'function' && backing instanceof SharedArrayBuffer;
    if (!useShared && !(backing instanceof ArrayBuffer)) {
      throw new TypeError('buffer must be a SharedArrayBuffer or ArrayBuffer');
    }
    if (backing.byteLength < RING_HEADER_BYTES) {
      throw new RangeError('Ring buffer backing storage is too small');
    }
    const header = new Uint32Array(backing, 0, RING_HEADER_WORDS);
    const magic = useShared ? Atomics.load(header, CTRL_MAGIC) : header[CTRL_MAGIC];
    if (magic !== RING_MAGIC) {
      throw new Error('Invalid AudioRingBuffer header magic');
    }
    safeChannels = useShared ? Atomics.load(header, CTRL_CHANNELS) : header[CTRL_CHANNELS];
    safeCap = useShared ? Atomics.load(header, CTRL_CAPACITY_FRAMES) : header[CTRL_CAPACITY_FRAMES];
    if (!isPowerOfTwo(safeCap) || safeChannels < 1 || safeChannels > 8) {
      throw new Error('Corrupt AudioRingBuffer header geometry');
    }
    const minBytes = RING_HEADER_BYTES + safeCap * safeChannels * Float32Array.BYTES_PER_ELEMENT;
    if (backing.byteLength < minBytes) {
      throw new RangeError('Ring buffer backing storage is truncated');
    }
  } else {
    safeCap = nextPowerOfTwo(capacityFrames);
    safeChannels = Math.max(1, Math.min(8, Math.floor(Number(channels) || 2)));
    const totalBytes = RING_HEADER_BYTES + safeCap * safeChannels * Float32Array.BYTES_PER_ELEMENT;
    if (shared && supportsSharedAudioRing(globalObj)) {
      try {
        backing = new globalObj.SharedArrayBuffer(totalBytes);
        useShared = true;
      } catch {
        backing = new ArrayBuffer(totalBytes);
        useShared = false;
      }
    } else {
      backing = new ArrayBuffer(totalBytes);
      useShared = false;
    }
    const initCtrl = new Uint32Array(backing, 0, RING_HEADER_WORDS);
    initCtrl[CTRL_WRITE_FRAME] = 0;
    initCtrl[CTRL_READ_FRAME] = 0;
    initCtrl[CTRL_UNDERRUNS] = 0;
    initCtrl[CTRL_DROPPED_FRAMES] = 0;
    initCtrl[CTRL_PAUSED] = 0;
    initCtrl[CTRL_CHANNELS] = safeChannels;
    initCtrl[CTRL_CAPACITY_FRAMES] = safeCap;
    initCtrl[CTRL_MAGIC] = RING_MAGIC;
  }

  const ctrl = new Uint32Array(backing, 0, RING_HEADER_WORDS);
  const data = new Float32Array(backing, RING_HEADER_BYTES, safeCap * safeChannels);
  const mask = safeCap - 1;

  const loadCtrl = useShared
    ? (index) => Atomics.load(ctrl, index) >>> 0
    : (index) => ctrl[index] >>> 0;
  const storeCtrl = useShared
    ? (index, value) => { Atomics.store(ctrl, index, value >>> 0); }
    : (index, value) => { ctrl[index] = value >>> 0; };
  const addCtrl = useShared
    ? (index, delta) => (Atomics.add(ctrl, index, delta >>> 0) + (delta >>> 0)) >>> 0
    : (index, delta) => {
      ctrl[index] = (ctrl[index] + (delta >>> 0)) >>> 0;
      return ctrl[index];
    };

  function availableReadFrames() {
    const wr = loadCtrl(CTRL_WRITE_FRAME);
    const rd = loadCtrl(CTRL_READ_FRAME);
    return (wr - rd) >>> 0;
  }

  function availableWriteFrames() {
    return safeCap - availableReadFrames();
  }

  // Producer: write interleaved Float32 samples. Returns number of frames written.
  function writeInterleaved(samples, frameCount = Math.floor((samples?.length || 0) / safeChannels)) {
    if (!samples || frameCount <= 0) return 0;
    const maxInputFrames = Math.floor(samples.length / safeChannels);
    const requested = Math.min(frameCount, maxInputFrames);
    if (requested <= 0) return 0;

    const rd = loadCtrl(CTRL_READ_FRAME);
    const wr = loadCtrl(CTRL_WRITE_FRAME);
    const free = safeCap - ((wr - rd) >>> 0);
    const toWrite = requested < free ? requested : free;

    if (toWrite > 0) {
      const startFrame = wr & mask;
      const firstFrames = Math.min(toWrite, safeCap - startFrame);
      const firstSamples = firstFrames * safeChannels;
      const dstOffset = startFrame * safeChannels;
      for (let i = 0; i < firstSamples; i += 1) {
        data[dstOffset + i] = samples[i];
      }
      const secondFrames = toWrite - firstFrames;
      if (secondFrames > 0) {
        const secondSamples = secondFrames * safeChannels;
        for (let i = 0; i < secondSamples; i += 1) {
          data[i] = samples[firstSamples + i];
        }
      }
      storeCtrl(CTRL_WRITE_FRAME, (wr + toWrite) >>> 0);
    }

    if (toWrite < requested) {
      addCtrl(CTRL_DROPPED_FRAMES, requested - toWrite);
    }
    return toWrite;
  }

  // Producer: write planar Float32 channel arrays. Returns number of frames written.
  function writePlanar(channelArrays, frameCount = channelArrays?.[0]?.length || 0) {
    if (!channelArrays || channelArrays.length === 0 || frameCount <= 0) return 0;
    const chCopy = Math.min(channelArrays.length, safeChannels);
    const rd = loadCtrl(CTRL_READ_FRAME);
    const wr = loadCtrl(CTRL_WRITE_FRAME);
    const free = safeCap - ((wr - rd) >>> 0);
    const toWrite = frameCount < free ? frameCount : free;

    if (toWrite > 0) {
      for (let f = 0; f < toWrite; f += 1) {
        const base = ((wr + f) & mask) * safeChannels;
        for (let ch = 0; ch < chCopy; ch += 1) {
          data[base + ch] = channelArrays[ch][f];
        }
        for (let ch = chCopy; ch < safeChannels; ch += 1) {
          data[base + ch] = 0;
        }
      }
      storeCtrl(CTRL_WRITE_FRAME, (wr + toWrite) >>> 0);
    }

    if (toWrite < frameCount) {
      addCtrl(CTRL_DROPPED_FRAMES, frameCount - toWrite);
    }
    return toWrite;
  }

  // Consumer: read directly into planar Web Audio output channels (zero allocations).
  function readPlanar(outputs, frameCount = outputs?.[0]?.length || 0, dstStartFrame = 0) {
    if (!outputs || outputs.length === 0 || frameCount <= 0) return 0;
    const wr = loadCtrl(CTRL_WRITE_FRAME);
    const rd = loadCtrl(CTRL_READ_FRAME);
    const avail = (wr - rd) >>> 0;
    const toRead = frameCount < avail ? frameCount : avail;

    if (toRead > 0) {
      const chOut = outputs.length;
      const chCopy = chOut < safeChannels ? chOut : safeChannels;
      const startFrame = rd & mask;
      const firstFrames = Math.min(toRead, safeCap - startFrame);

      let src = startFrame * safeChannels;
      for (let i = 0; i < firstFrames; i += 1) {
        const dstIdx = dstStartFrame + i;
        for (let ch = 0; ch < chCopy; ch += 1) {
          outputs[ch][dstIdx] = data[src + ch];
        }
        src += safeChannels;
      }

      const secondFrames = toRead - firstFrames;
      if (secondFrames > 0) {
        src = 0;
        const baseDst = dstStartFrame + firstFrames;
        for (let i = 0; i < secondFrames; i += 1) {
          const dstIdx = baseDst + i;
          for (let ch = 0; ch < chCopy; ch += 1) {
            outputs[ch][dstIdx] = data[src + ch];
          }
          src += safeChannels;
        }
      }

      for (let ch = chCopy; ch < chOut; ch += 1) {
        outputs[ch].fill(0, dstStartFrame, dstStartFrame + toRead);
      }

      storeCtrl(CTRL_READ_FRAME, (rd + toRead) >>> 0);
    }

    return toRead;
  }

  // Consumer: read interleaved Float32 samples into pre-allocated destination (zero allocations).
  function readInterleaved(dest, frameCount = Math.floor((dest?.length || 0) / safeChannels)) {
    if (!dest || frameCount <= 0) return 0;
    const maxDestFrames = Math.floor(dest.length / safeChannels);
    const requested = Math.min(frameCount, maxDestFrames);
    if (requested <= 0) return 0;

    const wr = loadCtrl(CTRL_WRITE_FRAME);
    const rd = loadCtrl(CTRL_READ_FRAME);
    const avail = (wr - rd) >>> 0;
    const toRead = requested < avail ? requested : avail;

    if (toRead > 0) {
      const startFrame = rd & mask;
      const firstFrames = Math.min(toRead, safeCap - startFrame);
      const firstSamples = firstFrames * safeChannels;
      const srcOffset = startFrame * safeChannels;
      for (let i = 0; i < firstSamples; i += 1) {
        dest[i] = data[srcOffset + i];
      }
      const secondFrames = toRead - firstFrames;
      if (secondFrames > 0) {
        const secondSamples = secondFrames * safeChannels;
        for (let i = 0; i < secondSamples; i += 1) {
          dest[firstSamples + i] = data[i];
        }
      }
      storeCtrl(CTRL_READ_FRAME, (rd + toRead) >>> 0);
    }

    return toRead;
  }

  function discardAll() {
    const wr = loadCtrl(CTRL_WRITE_FRAME);
    storeCtrl(CTRL_READ_FRAME, wr);
  }

  function recordUnderrun() {
    return addCtrl(CTRL_UNDERRUNS, 1);
  }

  function setPaused(paused) {
    storeCtrl(CTRL_PAUSED, paused ? 1 : 0);
  }

  return {
    get buffer() { return backing; },
    get shared() { return useShared; },
    get channels() { return safeChannels; },
    get capacityFrames() { return safeCap; },
    get underruns() { return loadCtrl(CTRL_UNDERRUNS); },
    get droppedFrames() { return loadCtrl(CTRL_DROPPED_FRAMES); },
    get paused() { return loadCtrl(CTRL_PAUSED) !== 0; },
    availableReadFrames,
    availableWriteFrames,
    writeInterleaved,
    writePlanar,
    readPlanar,
    readInterleaved,
    discardAll,
    recordUnderrun,
    setPaused,
  };
}

export function createAudioWorkletCore({
  sab = null,
  sampleRate = 48000,
  channels = 2,
  capacityFrames = DEFAULT_CAPACITY_FRAMES,
  prebufferRatio = DEFAULT_PREBUFFER_RATIO,
  prebufferFrames = null,
  fadeMs = DEFAULT_FADE_MS,
} = {}) {
  const ring = sab
    ? createAudioRingBuffer({ buffer: sab })
    : createAudioRingBuffer({ capacityFrames, channels, shared: false });

  const safeChannels = ring.channels;
  const safeRate = Math.max(8000, Math.floor(Number(sampleRate) || 48000));
  const rawRatio = Number(prebufferRatio);
  const clampedRatio = Number.isFinite(rawRatio) ? Math.max(0, Math.min(0.95, rawRatio)) : DEFAULT_PREBUFFER_RATIO;
  const targetPrebuffer = prebufferFrames !== null && prebufferFrames !== undefined
    ? Math.max(0, Math.min(ring.capacityFrames, Math.floor(Number(prebufferFrames) || 0)))
    : clampedRatio === 0
      ? 0
      : Math.max(RENDER_QUANTUM, Math.floor(ring.capacityFrames * clampedRatio));
  const fadeSamples = Math.max(0, Math.round((safeRate * Math.max(0, Number(fadeMs) || 0)) / 1000));

  const lastSamples = new Float32Array(safeChannels);
  const fadeOutStart = new Float32Array(safeChannels);

  let state = targetPrebuffer > 0 ? 'buffering' : 'playing';
  let localPaused = false;
  let fadeInPos = 0;
  let fadeOutRemaining = 0;

  function zeroRange(outputs, startFrame, endFrame) {
    for (let ch = 0; ch < outputs.length; ch += 1) {
      outputs[ch].fill(0, startFrame, endFrame);
    }
    lastSamples.fill(0);
  }

  function beginFadeOut() {
    if (fadeSamples <= 0) {
      fadeOutRemaining = 0;
      state = 'buffering';
      lastSamples.fill(0);
      return;
    }
    let hasSignal = false;
    for (let ch = 0; ch < safeChannels; ch += 1) {
      fadeOutStart[ch] = lastSamples[ch];
      if (Math.abs(lastSamples[ch]) > 1e-6) hasSignal = true;
    }
    if (hasSignal) {
      fadeOutRemaining = fadeSamples;
      state = 'fading_out';
    } else {
      fadeOutRemaining = 0;
      state = 'buffering';
    }
  }

  function renderFadeOut(outputs, startFrame, totalFrames) {
    const chCount = outputs.length < safeChannels ? outputs.length : safeChannels;
    for (let i = startFrame; i < totalFrames; i += 1) {
      if (fadeOutRemaining > 0) {
        fadeOutRemaining -= 1;
        const gain = fadeOutRemaining / fadeSamples;
        for (let ch = 0; ch < chCount; ch += 1) {
          const val = fadeOutStart[ch] * gain;
          outputs[ch][i] = val;
          lastSamples[ch] = val;
        }
      } else {
        for (let ch = 0; ch < chCount; ch += 1) {
          outputs[ch][i] = 0;
          lastSamples[ch] = 0;
        }
      }
    }
    for (let ch = chCount; ch < outputs.length; ch += 1) {
      outputs[ch].fill(0, startFrame, totalFrames);
    }
    if (fadeOutRemaining === 0) {
      state = 'buffering';
    }
  }

  function applyFadeIn(outputs, startFrame, count) {
    if (fadeSamples <= 0 || fadeInPos >= fadeSamples) return;
    const chCount = outputs.length < safeChannels ? outputs.length : safeChannels;
    const end = startFrame + count;
    for (let i = startFrame; i < end; i += 1) {
      if (fadeInPos >= fadeSamples) break;
      fadeInPos += 1;
      const gain = fadeInPos / fadeSamples;
      for (let ch = 0; ch < chCount; ch += 1) {
        outputs[ch][i] *= gain;
      }
    }
  }

  function pushPortSamples(samples) {
    if (ring.shared || !samples || samples.length === 0) return 0;
    return ring.writeInterleaved(samples);
  }

  function setPaused(paused) {
    const next = Boolean(paused);
    localPaused = next;
    ring.setPaused(next);
    if (next && state === 'playing') {
      beginFadeOut();
    }
  }

  function reset() {
    ring.discardAll();
    fadeInPos = 0;
    beginFadeOut();
  }

  // Hot audio render callback: strictly zero heap allocations.
  function processBlock(outputs) {
    if (!outputs || outputs.length === 0) return true;
    const frames = outputs[0].length;
    if (frames <= 0) return true;
    const chCount = outputs.length < safeChannels ? outputs.length : safeChannels;
    const isPaused = localPaused || ring.paused;

    if (state === 'fading_out') {
      renderFadeOut(outputs, 0, frames);
      return true;
    }

    if (isPaused) {
      zeroRange(outputs, 0, frames);
      return true;
    }

    if (state === 'buffering') {
      if (ring.availableReadFrames() < targetPrebuffer) {
        zeroRange(outputs, 0, frames);
        return true;
      }
      state = 'playing';
      fadeInPos = 0;
    }

    const got = ring.readPlanar(outputs, frames, 0);
    if (got < frames) {
      ring.recordUnderrun();
      if (got > 0) {
        applyFadeIn(outputs, 0, got);
        for (let ch = 0; ch < chCount; ch += 1) {
          lastSamples[ch] = outputs[ch][got - 1];
        }
      }
      beginFadeOut();
      if (state === 'fading_out') {
        renderFadeOut(outputs, got, frames);
      } else {
        zeroRange(outputs, got, frames);
      }
      return true;
    }

    applyFadeIn(outputs, 0, frames);
    for (let ch = 0; ch < chCount; ch += 1) {
      lastSamples[ch] = outputs[ch][frames - 1];
    }
    return true;
  }

  return {
    get mode() { return ring.shared ? 'sab' : 'fallback'; },
    get state() { return state; },
    get channels() { return safeChannels; },
    get capacityFrames() { return ring.capacityFrames; },
    get prebufferFrames() { return targetPrebuffer; },
    get fadeSamples() { return fadeSamples; },
    get underruns() { return ring.underruns; },
    get droppedFrames() { return ring.droppedFrames; },
    availableReadFrames: () => ring.availableReadFrames(),
    pushPortSamples,
    setPaused,
    reset,
    processBlock,
  };
}

export function createAudioRingSink({
  audioContext = null,
  workletUrl = new URL('./cozy-audio-ring.mjs', import.meta.url),
  sampleRate = 48000,
  channels = 2,
  capacityFrames = DEFAULT_CAPACITY_FRAMES,
  prebufferRatio = DEFAULT_PREBUFFER_RATIO,
  prebufferFrames = null,
  fadeMs = DEFAULT_FADE_MS,
  forceFallback = false,
  AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext,
  AudioWorkletNodeCtor = globalThis.AudioWorkletNode,
  globalObj = globalThis,
} = {}) {
  const safeChannels = Math.max(1, Math.min(8, Math.floor(Number(channels) || 2)));
  const requestedRate = Math.max(8000, Math.floor(Number(sampleRate) || 48000));
  const safeCap = nextPowerOfTwo(capacityFrames);

  let ring = null;
  if (!forceFallback && supportsSharedAudioRing(globalObj)) {
    const candidate = createAudioRingBuffer({
      capacityFrames: safeCap,
      channels: safeChannels,
      shared: true,
      globalObj,
    });
    if (candidate.shared) {
      ring = candidate;
    }
  }
  const useSab = ring !== null;

  let ctx = audioContext;
  let ownsContext = false;
  let node = null;
  let started = false;
  let destroyed = false;
  let int16Scratch = new Float32Array(0);
  let pushedFrames = 0;
  let fallbackDroppedFrames = 0;
  let fallbackUnderruns = 0;

  async function start({ connectTo = null } = {}) {
    if (destroyed) throw new Error('Cozy audio ring sink has been destroyed');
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
    node = new AudioWorkletNodeCtor(ctx, COZY_AUDIO_RING_PROCESSOR, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [safeChannels],
      processorOptions: {
        sab: useSab ? ring.buffer : null,
        sampleRate: ctx.sampleRate || requestedRate,
        channels: safeChannels,
        capacityFrames: safeCap,
        prebufferRatio,
        prebufferFrames,
        fadeMs,
      },
    });
    if (node.port && !useSab) {
      node.port.onmessage = (event) => {
        const msg = event?.data;
        if (msg?.type === 'underrun' && Number.isFinite(msg.count)) {
          fallbackUnderruns = msg.count;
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

  function pushInterleaved(samples) {
    if (destroyed || !samples || samples.length === 0) return 0;
    const f32 = samples instanceof Float32Array ? samples : new Float32Array(samples);
    const totalFrames = Math.floor(f32.length / safeChannels);
    if (totalFrames <= 0) return 0;

    if (useSab) {
      const written = ring.writeInterleaved(f32, totalFrames);
      pushedFrames += written;
      return written;
    }

    if (!node?.port) {
      fallbackDroppedFrames += totalFrames;
      return 0;
    }
    const alignedSamples = totalFrames * safeChannels;
    const transfer = new Float32Array(alignedSamples);
    transfer.set(f32.subarray(0, alignedSamples));
    node.port.postMessage({ type: 'pcm', samples: transfer.buffer }, [transfer.buffer]);
    pushedFrames += totalFrames;
    return totalFrames;
  }

  function pushPlanar(channelArrays, frameCount = channelArrays?.[0]?.length || 0) {
    if (destroyed || !channelArrays || frameCount <= 0) return 0;
    if (useSab) {
      const written = ring.writePlanar(channelArrays, frameCount);
      pushedFrames += written;
      return written;
    }
    const interleaved = new Float32Array(frameCount * safeChannels);
    const chCopy = Math.min(channelArrays.length, safeChannels);
    for (let f = 0; f < frameCount; f += 1) {
      const base = f * safeChannels;
      for (let ch = 0; ch < chCopy; ch += 1) {
        interleaved[base + ch] = channelArrays[ch][f];
      }
    }
    return pushInterleaved(interleaved);
  }

  function pushInt16(int16Samples) {
    if (destroyed || !int16Samples || int16Samples.length === 0) return 0;
    const len = int16Samples.length;
    if (int16Scratch.length < len) {
      int16Scratch = new Float32Array(len);
    }
    for (let i = 0; i < len; i += 1) {
      int16Scratch[i] = int16Samples[i] / 32768;
    }
    return pushInterleaved(int16Scratch.subarray(0, len));
  }

  function pause() {
    if (useSab) {
      ring.setPaused(true);
    } else {
      node?.port?.postMessage({ type: 'pause', paused: true });
    }
  }

  function resume() {
    if (ctx?.state === 'suspended') ctx.resume?.().catch(() => {});
    if (useSab) {
      ring.setPaused(false);
    } else {
      node?.port?.postMessage({ type: 'pause', paused: false });
    }
  }

  function clear() {
    if (useSab) {
      ring.discardAll();
    } else {
      node?.port?.postMessage({ type: 'clear' });
    }
  }

  async function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      pause();
      node?.disconnect?.();
    } catch { /* ignore */ }
    node = null;
    if (ownsContext && ctx && typeof ctx.close === 'function') {
      await ctx.close().catch(() => {});
    }
    ctx = null;
  }

  return {
    get mode() { return useSab ? 'sab' : 'fallback'; },
    get started() { return started; },
    get ring() { return ring; },
    get fillRatio() {
      if (!ring) return null;
      return Number((ring.availableReadFrames() / ring.capacityFrames).toFixed(3));
    },
    start,
    pushInterleaved,
    pushPlanar,
    pushInt16,
    pause,
    resume,
    clear,
    destroy,
    stats() {
      return {
        mode: useSab ? 'sab' : 'fallback',
        channels: safeChannels,
        sampleRate: ctx?.sampleRate || requestedRate,
        capacityFrames: safeCap,
        availableFrames: ring ? ring.availableReadFrames() : null,
        pushedFrames,
        droppedFrames: ring ? ring.droppedFrames : fallbackDroppedFrames,
        underruns: ring ? ring.underruns : fallbackUnderruns,
      };
    },
  };
}

if (typeof globalThis.AudioWorkletProcessor === 'function' && typeof globalThis.registerProcessor === 'function') {
  class CozyAudioRingProcessor extends globalThis.AudioWorkletProcessor {
    constructor(options) {
      super();
      const opts = options?.processorOptions || {};
      this._core = createAudioWorkletCore({
        sab: opts.sab || null,
        sampleRate: globalThis.sampleRate || opts.sampleRate || 48000,
        channels: opts.channels || 2,
        capacityFrames: opts.capacityFrames || DEFAULT_CAPACITY_FRAMES,
        prebufferRatio: opts.prebufferRatio ?? DEFAULT_PREBUFFER_RATIO,
        prebufferFrames: opts.prebufferFrames ?? null,
        fadeMs: opts.fadeMs ?? DEFAULT_FADE_MS,
      });
      this._lastReportedUnderruns = 0;
      this._underrunMsg = { type: 'underrun', count: 0 };
      this.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'pcm' && msg.samples) {
          const f32 = msg.samples instanceof Float32Array ? msg.samples : new Float32Array(msg.samples);
          this._core.pushPortSamples(f32);
        } else if (msg.type === 'pause') {
          this._core.setPaused(Boolean(msg.paused));
        } else if (msg.type === 'clear') {
          this._core.reset();
        }
      };
    }

    process(_inputs, outputs) {
      const output = outputs[0];
      if (output && output.length > 0) {
        this._core.processBlock(output);
        if (this._core.mode !== 'sab' && this._core.underruns !== this._lastReportedUnderruns) {
          this._lastReportedUnderruns = this._core.underruns;
          this._underrunMsg.count = this._lastReportedUnderruns;
          this.port.postMessage(this._underrunMsg);
        }
      }
      return true;
    }
  }

  globalThis.registerProcessor(COZY_AUDIO_RING_PROCESSOR, CozyAudioRingProcessor);
}
