// Zero-crackle AudioWorklet processor for Cozy Arcade games.
// Uses vendored padenot/ringbuf.js (MPL-2.0) on the SharedArrayBuffer fast path and an allocation-free
// internal ring buffer on the MessagePort fallback path.
// Enforces a 45% pre-buffer threshold before playback/recovery and 5 ms linear fade-in/out on start and underrun.

import { AudioReader, RingBuffer, deinterleave } from './vendor/ringbuf.mjs';

export const COZY_AUDIO_PROCESSOR_NAME = 'cozy-audio-processor';
export const DEFAULT_PREBUFFER_RATIO = 0.45;
export const DEFAULT_FADE_MS = 5;
const RENDER_QUANTUM = 128;

export function createCozyAudioCore({
  sampleRate = 48000,
  channels = 2,
  capacityFrames = 5760,
  prebufferRatio = DEFAULT_PREBUFFER_RATIO,
  fadeMs = DEFAULT_FADE_MS,
  sab = null,
} = {}) {
  const safeChannels = Math.max(1, Math.min(8, Math.floor(channels)));
  const safeRate = Math.max(8000, Math.floor(sampleRate));
  const fadeSamples = Math.max(1, Math.round((safeRate * Math.max(0, fadeMs)) / 1000));
  const clampedPrebuffer = Math.max(0, Math.min(0.95, Number(prebufferRatio) || DEFAULT_PREBUFFER_RATIO));

  let mode = 'port';
  let sabReader = null;
  let totalCapacitySamples = Math.max(RENDER_QUANTUM * 2, Math.floor(capacityFrames)) * safeChannels;

  // MessagePort fallback ring (allocation-free in processBlock)
  let portRing = null;
  let portRead = 0;
  let portWrite = 0;
  let portStored = 0;

  if (sab && typeof SharedArrayBuffer === 'function' && sab instanceof SharedArrayBuffer) {
    const rb = new RingBuffer(sab, Float32Array);
    sabReader = new AudioReader(rb);
    totalCapacitySamples = Math.floor(rb.capacity() / safeChannels) * safeChannels;
    mode = 'sab';
  } else {
    portRing = new Float32Array(totalCapacitySamples);
  }

  const prebufferFrames = Math.max(
    RENDER_QUANTUM,
    Math.floor((totalCapacitySamples / safeChannels) * clampedPrebuffer),
  );
  const prebufferSamples = prebufferFrames * safeChannels;

  const interleaved = new Float32Array(RENDER_QUANTUM * safeChannels);
  const lastSamples = new Float32Array(safeChannels);
  const fadeOutStart = new Float32Array(safeChannels);

  let state = 'buffering'; // 'buffering' | 'playing' | 'fading_out'
  let paused = false;
  let fadeInPos = 0;
  let fadeOutRemaining = 0;
  let underruns = 0;
  let portDroppedSamples = 0;

  function availableSamples() {
    if (sabReader) return sabReader.availableRead();
    return portStored;
  }

  function pushPortSamples(samples) {
    if (!portRing || !samples || !samples.length) return 0;
    const cap = portRing.length;
    const free = cap - portStored;
    const aligned = Math.floor(Math.min(samples.length, free) / safeChannels) * safeChannels;
    if (aligned < samples.length) {
      portDroppedSamples += samples.length - aligned;
    }
    if (aligned <= 0) return 0;
    const first = Math.min(cap - portWrite, aligned);
    portRing.set(samples.subarray(0, first), portWrite);
    const second = aligned - first;
    if (second > 0) {
      portRing.set(samples.subarray(first, aligned), 0);
    }
    portWrite = (portWrite + aligned) % cap;
    portStored += aligned;
    return aligned;
  }

  function popSamples(dest, count) {
    if (sabReader) {
      const target = count === dest.length ? dest : dest.subarray(0, count);
      return sabReader.dequeue(target);
    }
    const cap = portRing.length;
    const toRead = Math.min(portStored, count);
    if (toRead <= 0) return 0;
    const first = Math.min(cap - portRead, toRead);
    dest.set(portRing.subarray(portRead, portRead + first), 0);
    const second = toRead - first;
    if (second > 0) {
      dest.set(portRing.subarray(0, second), first);
    }
    portRead = (portRead + toRead) % cap;
    portStored -= toRead;
    return toRead;
  }

  function clearPort() {
    portRead = 0;
    portWrite = 0;
    portStored = 0;
  }

  function beginFadeOut() {
    let nonZero = false;
    for (let ch = 0; ch < safeChannels; ch += 1) {
      fadeOutStart[ch] = lastSamples[ch];
      if (Math.abs(lastSamples[ch]) > 1e-6) nonZero = true;
    }
    if (nonZero) {
      fadeOutRemaining = fadeSamples;
      state = 'fading_out';
    } else {
      fadeOutRemaining = 0;
      state = 'buffering';
    }
  }

  function zeroOutputs(outputs, frames) {
    for (let ch = 0; ch < outputs.length; ch += 1) {
      outputs[ch].fill(0, 0, frames);
    }
    lastSamples.fill(0);
  }

  function renderFadeOut(outputs, startFrame, frames) {
    const chCount = Math.min(outputs.length, safeChannels);
    for (let i = startFrame; i < frames; i += 1) {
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
      outputs[ch].fill(0, startFrame, frames);
    }
    if (fadeOutRemaining === 0) {
      state = 'buffering';
    }
  }

  function setPaused(nextPaused) {
    const flag = Boolean(nextPaused);
    if (flag === paused) return;
    paused = flag;
    if (paused && state === 'playing') {
      beginFadeOut();
    }
  }

  function reset() {
    clearPort();
    if (sabReader) {
      while (sabReader.availableRead() > 0) {
        if (sabReader.dequeue(interleaved) === 0) break;
      }
    }
    fadeInPos = 0;
    beginFadeOut();
  }

  function processBlock(outputs) {
    if (!outputs || outputs.length === 0) return true;
    const frames = outputs[0].length;
    const chCount = Math.min(outputs.length, safeChannels);
    const needed = frames * safeChannels;

    if (state === 'fading_out') {
      renderFadeOut(outputs, 0, frames);
      return true;
    }

    if (paused) {
      zeroOutputs(outputs, frames);
      return true;
    }

    if (state === 'buffering') {
      if (availableSamples() < prebufferSamples) {
        zeroOutputs(outputs, frames);
        return true;
      }
      state = 'playing';
      fadeInPos = 0;
    }

    // state === 'playing'
    const avail = availableSamples();
    if (avail < needed) {
      underruns += 1;
      const availFrames = Math.floor(avail / safeChannels);
      if (availFrames > 0) {
        const scratch = availFrames * safeChannels <= interleaved.length
          ? interleaved
          : new Float32Array(availFrames * safeChannels);
        popSamples(scratch, availFrames * safeChannels);
        for (let i = 0; i < availFrames; i += 1) {
          let gain = 1;
          if (fadeInPos < fadeSamples) {
            fadeInPos += 1;
            gain = fadeInPos / fadeSamples;
          }
          const base = i * safeChannels;
          for (let ch = 0; ch < chCount; ch += 1) {
            const val = scratch[base + ch] * gain;
            outputs[ch][i] = val;
            lastSamples[ch] = val;
          }
        }
      }
      beginFadeOut();
      if (state === 'fading_out') {
        renderFadeOut(outputs, availFrames, frames);
      } else {
        for (let ch = 0; ch < outputs.length; ch += 1) {
          outputs[ch].fill(0, availFrames, frames);
        }
      }
      return true;
    }

    const scratch = needed <= interleaved.length ? interleaved : new Float32Array(needed);
    popSamples(scratch, needed);

    if (frames === RENDER_QUANTUM && outputs.length === safeChannels && scratch.length === needed) {
      deinterleave(scratch, outputs);
    } else {
      for (let i = 0; i < frames; i += 1) {
        const base = i * safeChannels;
        for (let ch = 0; ch < chCount; ch += 1) {
          outputs[ch][i] = scratch[base + ch];
        }
      }
      for (let ch = chCount; ch < outputs.length; ch += 1) {
        outputs[ch].fill(0, 0, frames);
      }
    }

    if (fadeInPos < fadeSamples) {
      for (let i = 0; i < frames; i += 1) {
        if (fadeInPos >= fadeSamples) break;
        fadeInPos += 1;
        const gain = fadeInPos / fadeSamples;
        for (let ch = 0; ch < chCount; ch += 1) {
          outputs[ch][i] *= gain;
        }
      }
    }

    for (let ch = 0; ch < chCount; ch += 1) {
      lastSamples[ch] = outputs[ch][frames - 1];
    }
    return true;
  }

  return {
    get mode() { return mode; },
    get state() { return state; },
    get prebufferFrames() { return prebufferFrames; },
    get fadeSamples() { return fadeSamples; },
    get underruns() { return underruns; },
    get droppedSamples() { return portDroppedSamples; },
    availableSamples,
    pushPortSamples,
    setPaused,
    reset,
    processBlock,
  };
}

if (typeof globalThis.AudioWorkletProcessor === 'function' && typeof globalThis.registerProcessor === 'function') {
  class CozyAudioProcessor extends globalThis.AudioWorkletProcessor {
    constructor(options) {
      super();
      const opts = options?.processorOptions || {};
      this._core = createCozyAudioCore({
        sampleRate: globalThis.sampleRate || opts.sampleRate || 48000,
        channels: opts.channels || 2,
        capacityFrames: opts.capacityFrames || 5760,
        prebufferRatio: opts.prebufferRatio ?? DEFAULT_PREBUFFER_RATIO,
        fadeMs: opts.fadeMs ?? DEFAULT_FADE_MS,
        sab: opts.sab || null,
      });
      this._lastReportedUnderruns = 0;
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
        if (this._core.underruns !== this._lastReportedUnderruns) {
          this._lastReportedUnderruns = this._core.underruns;
          this.port.postMessage({ type: 'underrun', count: this._lastReportedUnderruns });
        }
      }
      return true;
    }
  }

  globalThis.registerProcessor(COZY_AUDIO_PROCESSOR_NAME, CozyAudioProcessor);
}
