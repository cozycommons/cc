import { MIC_RATE } from "./mic";

export const AB_GAP_MS = 350;

export type AbReplayPhase = "idle" | "actor" | "gap" | "me";
export type AbReplayMode = "ab" | "me" | null;
export type PcmSamples = Int16Array | Float32Array;

export interface AbReplayState {
  phase: AbReplayPhase;
  mode: AbReplayMode;
  hasTake: boolean;
}

export interface AudioBufferFactory {
  createBuffer: (numberOfChannels: number, length: number, sampleRate: number) => AudioBuffer;
}

export interface ReplayAudioBackend extends AudioBufferFactory {
  resume?: () => Promise<void> | void;
  decodeAudioData: (audioData: ArrayBuffer) => Promise<AudioBuffer>;
  playBuffer: (buffer: AudioBuffer, signal: AbortSignal) => Promise<void>;
  close?: () => Promise<void> | void;
}

export interface AbReplayControllerOptions {
  createBackend?: () => ReplayAudioBackend | null;
  gapMs?: number;
  onStateChange?: (state: AbReplayState) => void;
}

function clampSample(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  if (sample > 1) return 1;
  if (sample < -1) return -1;
  return sample;
}

export function zeroPcm(samples: PcmSamples | null | undefined): void {
  if (!samples || samples.length === 0) return;
  samples.fill(0);
}

export function zeroAudioBuffer(buffer: AudioBuffer | null | undefined): void {
  if (!buffer) return;
  try {
    const channels = typeof buffer.numberOfChannels === "number" ? buffer.numberOfChannels : 1;
    for (let ch = 0; ch < channels; ch += 1) {
      buffer.getChannelData(ch)?.fill(0);
    }
  } catch {
    // Ignore detached or non-writable stub buffers during cleanup.
  }
}

export function pcmToAudioBuffer(
  pcm: PcmSamples,
  sampleRate: number,
  factory: AudioBufferFactory,
): AudioBuffer | null {
  if (pcm.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return null;
  }
  const buffer = factory.createBuffer(1, pcm.length, sampleRate);
  const channel = buffer.getChannelData(0);
  if (pcm instanceof Int16Array) {
    for (let i = 0; i < pcm.length; i += 1) {
      channel[i] = clampSample(pcm[i] / 32768);
    }
  } else {
    for (let i = 0; i < pcm.length; i += 1) {
      channel[i] = clampSample(pcm[i]);
    }
  }
  return buffer;
}

export class EphemeralTake {
  private pcm: PcmSamples | null = null;
  private sampleRate = MIC_RATE;
  private buffer: AudioBuffer | null = null;
  private factory: AudioBufferFactory | null = null;

  get hasTake(): boolean {
    return this.pcm !== null && this.pcm.length > 0;
  }

  get length(): number {
    return this.pcm?.length ?? 0;
  }

  store(samples: PcmSamples, sampleRate = MIC_RATE): void {
    this.clear();
    if (samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) return;
    this.pcm = samples instanceof Int16Array ? new Int16Array(samples) : new Float32Array(samples);
    this.sampleRate = sampleRate;
  }

  toAudioBuffer(factory: AudioBufferFactory): AudioBuffer | null {
    if (!this.pcm || this.pcm.length === 0) return null;
    if (this.buffer && this.factory === factory) return this.buffer;
    zeroAudioBuffer(this.buffer);
    this.buffer = pcmToAudioBuffer(this.pcm, this.sampleRate, factory);
    this.factory = this.buffer ? factory : null;
    return this.buffer;
  }

  clear(): void {
    zeroPcm(this.pcm);
    zeroAudioBuffer(this.buffer);
    this.pcm = null;
    this.buffer = null;
    this.factory = null;
  }
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createWebAudioBackend(): ReplayAudioBackend | null {
  if (typeof AudioContext === "undefined") return null;
  const context = new AudioContext();
  return {
    createBuffer: (channels, length, sampleRate) => context.createBuffer(channels, length, sampleRate),
    resume: async () => {
      if (context.state === "suspended") await context.resume();
    },
    decodeAudioData: (audioData) => context.decodeAudioData(audioData.slice(0)),
    playBuffer: (buffer, signal) => {
      if (signal.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          source.onended = null;
          resolve();
        };
        const onAbort = () => {
          try {
            source.stop();
          } catch {
            // Source may have already finished.
          }
          done();
        };
        source.onended = done;
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          source.start();
        } catch {
          done();
        }
      });
    },
    close: () => context.close().catch(() => undefined),
  };
}

export class AbReplayController {
  private readonly take = new EphemeralTake();
  private readonly createBackend: () => ReplayAudioBackend | null;
  private readonly gapMs: number;
  private readonly onStateChange?: (state: AbReplayState) => void;
  private backend: ReplayAudioBackend | null = null;
  private activeRun: AbortController | null = null;
  private phase: AbReplayPhase = "idle";
  private mode: AbReplayMode = null;

  constructor(options: AbReplayControllerOptions = {}) {
    this.createBackend = options.createBackend ?? createWebAudioBackend;
    this.gapMs = options.gapMs ?? AB_GAP_MS;
    this.onStateChange = options.onStateChange;
  }

  get state(): AbReplayState {
    return { phase: this.phase, mode: this.mode, hasTake: this.take.hasTake };
  }

  private emit(): void {
    this.onStateChange?.(this.state);
  }

  private ensureBackend(): ReplayAudioBackend | null {
    if (!this.backend) {
      this.backend = this.createBackend();
    }
    return this.backend;
  }

  setTake(samples: PcmSamples, sampleRate = MIC_RATE): void {
    this.stop();
    this.take.store(samples, sampleRate);
    this.emit();
  }

  clearTake(): void {
    this.stop();
    this.take.clear();
    this.emit();
  }

  stop(): void {
    if (this.activeRun) {
      const current = this.activeRun;
      this.activeRun = null;
      current.abort();
    }
    if (this.phase !== "idle" || this.mode !== null) {
      this.phase = "idle";
      this.mode = null;
      this.emit();
    }
  }

  async playActorThenMe(actorAudio: ArrayBuffer | null): Promise<void> {
    if (!actorAudio && !this.take.hasTake) return;
    this.stop();
    const backend = this.ensureBackend();
    if (!backend) return;

    const run = new AbortController();
    this.activeRun = run;
    this.mode = "ab";

    try {
      await backend.resume?.();
      if (run.signal.aborted) return;

      let playedActor = false;
      if (actorAudio) {
        this.phase = "actor";
        this.emit();
        const actorBuffer = await backend.decodeAudioData(actorAudio.slice(0)).catch(() => null);
        if (run.signal.aborted) return;
        if (actorBuffer) {
          await backend.playBuffer(actorBuffer, run.signal);
          playedActor = true;
        }
      }
      if (run.signal.aborted) return;

      if (playedActor && this.take.hasTake) {
        this.phase = "gap";
        this.emit();
        await waitAbortable(this.gapMs, run.signal);
      }
      if (run.signal.aborted) return;

      if (this.take.hasTake) {
        const myBuffer = this.take.toAudioBuffer(backend);
        if (myBuffer && !run.signal.aborted) {
          this.phase = "me";
          this.emit();
          await backend.playBuffer(myBuffer, run.signal);
        }
      }
    } finally {
      if (this.activeRun === run) {
        this.activeRun = null;
        this.phase = "idle";
        this.mode = null;
        this.emit();
      }
    }
  }

  async playMe(): Promise<void> {
    if (!this.take.hasTake) return;
    this.stop();
    const backend = this.ensureBackend();
    if (!backend) return;

    const run = new AbortController();
    this.activeRun = run;
    this.mode = "me";

    try {
      await backend.resume?.();
      if (run.signal.aborted) return;

      const myBuffer = this.take.toAudioBuffer(backend);
      if (!myBuffer || run.signal.aborted) return;

      this.phase = "me";
      this.emit();
      await backend.playBuffer(myBuffer, run.signal);
    } finally {
      if (this.activeRun === run) {
        this.activeRun = null;
        this.phase = "idle";
        this.mode = null;
        this.emit();
      }
    }
  }

  dispose(): void {
    this.clearTake();
    const backend = this.backend;
    this.backend = null;
    void backend?.close?.();
  }
}
