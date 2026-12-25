import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  AB_GAP_MS,
  AbReplayController,
  EphemeralTake,
  pcmToAudioBuffer,
  type AbReplayState,
  type AudioBufferFactory,
  type ReplayAudioBackend,
} from "./abReplay";

interface FakeAudioBuffer extends AudioBuffer {
  readonly data: Float32Array;
}

function makeFakeBuffer(length: number, sampleRate: number, initial?: Float32Array): FakeAudioBuffer {
  const data = initial ? new Float32Array(initial) : new Float32Array(length);
  return {
    length: data.length,
    sampleRate,
    duration: data.length / sampleRate,
    numberOfChannels: 1,
    data,
    getChannelData: () => data,
    copyFromChannel: vi.fn(),
    copyToChannel: vi.fn(),
  } as unknown as FakeAudioBuffer;
}

function makeFactory(): AudioBufferFactory {
  return {
    createBuffer: (_channels, length, sampleRate) => makeFakeBuffer(length, sampleRate),
  };
}

interface DeferredPlay {
  buffer: AudioBuffer;
  signal: AbortSignal;
  finish: () => void;
}

function makeFakeBackend() {
  const plays: DeferredPlay[] = [];
  const createdBuffers: FakeAudioBuffer[] = [];
  const close = vi.fn();
  const resume = vi.fn(async () => {});
  const decodeAudioData = vi.fn(async (buf: ArrayBuffer) => {
    const decoded = makeFakeBuffer(Math.max(1, buf.byteLength), 16_000, new Float32Array([0.25, -0.25]));
    return decoded;
  });

  const backend: ReplayAudioBackend = {
    createBuffer: (_channels, length, sampleRate) => {
      const created = makeFakeBuffer(length, sampleRate);
      createdBuffers.push(created);
      return created;
    },
    resume,
    decodeAudioData,
    playBuffer: (buffer, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", done);
          resolve();
        };
        signal.addEventListener("abort", done, { once: true });
        plays.push({ buffer, signal, finish: done });
      }),
    close,
  };

  return { backend, plays, createdBuffers, close, resume, decodeAudioData };
}

describe("pcmToAudioBuffer", () => {
  test("converts Int16Array PCM samples into normalized mono AudioBuffer", () => {
    const factory = makeFactory();
    const int16 = new Int16Array([-32768, -16384, 0, 16384, 32767]);
    const buffer = pcmToAudioBuffer(int16, 16_000, factory);

    expect(buffer).not.toBeNull();
    expect(buffer!.sampleRate).toBe(16_000);
    expect(buffer!.numberOfChannels).toBe(1);
    expect(buffer!.length).toBe(5);
    const channel = buffer!.getChannelData(0);
    expect(channel[0]).toBeCloseTo(-1, 5);
    expect(channel[1]).toBeCloseTo(-0.5, 5);
    expect(channel[2]).toBe(0);
    expect(channel[3]).toBeCloseTo(0.5, 5);
    expect(channel[4]).toBeCloseTo(32767 / 32768, 5);
  });

  test("converts Float32Array PCM samples and clamps out-of-range or non-finite values", () => {
    const factory = makeFactory();
    const float32 = new Float32Array([-1.8, -0.25, Number.NaN, Number.POSITIVE_INFINITY, 0.75, 2.5]);
    const buffer = pcmToAudioBuffer(float32, 16_000, factory);

    expect(buffer).not.toBeNull();
    const channel = Array.from(buffer!.getChannelData(0));
    expect(channel).toEqual([-1, -0.25, 0, 0, 0.75, 1]);
  });

  test("returns null for empty samples or invalid sample rate", () => {
    const factory = makeFactory();
    expect(pcmToAudioBuffer(new Float32Array(), 16_000, factory)).toBeNull();
    expect(pcmToAudioBuffer(new Int16Array(), 16_000, factory)).toBeNull();
    expect(pcmToAudioBuffer(new Float32Array([0.1]), 0, factory)).toBeNull();
    expect(pcmToAudioBuffer(new Float32Array([0.1]), -16_000, factory)).toBeNull();
  });
});

describe("EphemeralTake memory hygiene", () => {
  test("zero-fills cached AudioBuffer on clear and when overwritten by the next turn", () => {
    const factory = makeFactory();
    const take = new EphemeralTake();
    take.store(new Float32Array([0.4, -0.6, 0.2]), 16_000);
    expect(take.hasTake).toBe(true);

    const firstBuffer = take.toAudioBuffer(factory) as FakeAudioBuffer;
    expect(firstBuffer.data[0]).toBeCloseTo(0.4, 5);

    // Next turn overwrites and zeroes the previous AudioBuffer immediately.
    take.store(new Int16Array([16384, -16384]), 16_000);
    expect(Array.from(firstBuffer.data)).toEqual([0, 0, 0]);

    const secondBuffer = take.toAudioBuffer(factory) as FakeAudioBuffer;
    expect(secondBuffer.data[0]).toBeCloseTo(0.5, 5);

    // Clearing on sheet close zeroes memory and drops references.
    take.clear();
    expect(take.hasTake).toBe(false);
    expect(Array.from(secondBuffer.data)).toEqual([0, 0]);
    expect(take.toAudioBuffer(factory)).toBeNull();
  });
});

describe("AbReplayController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("plays Actor -> 350ms gap -> Me sequentially and reports every phase", async () => {
    const { backend, plays } = makeFakeBackend();
    const history: AbReplayState[] = [];
    const controller = new AbReplayController({
      createBackend: () => backend,
      onStateChange: (state) => history.push(state),
    });

    controller.setTake(new Float32Array([0.2, -0.2, 0.3]), 16_000);
    const actorAudio = new Uint8Array([1, 2, 3, 4]).buffer;

    const run = controller.playActorThenMe(actorAudio);
    await vi.advanceTimersByTimeAsync(0);

    expect(controller.state).toEqual({ phase: "actor", mode: "ab", hasTake: true });
    expect(plays).toHaveLength(1);

    // Actor finishes -> enters 350ms gap before learner voice.
    plays[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.state).toEqual({ phase: "gap", mode: "ab", hasTake: true });
    expect(plays).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(AB_GAP_MS - 10);
    expect(controller.state.phase).toBe("gap");
    expect(plays).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10);
    expect(controller.state).toEqual({ phase: "me", mode: "ab", hasTake: true });
    expect(plays).toHaveLength(2);

    plays[1].finish();
    await run;
    expect(controller.state).toEqual({ phase: "idle", mode: null, hasTake: true });
    expect(history.map((s) => s.phase)).toEqual(["idle", "actor", "gap", "me", "idle"]);
  });

  test("skips actor cleanly when no actor audio exists and still plays learner take", async () => {
    const { backend, plays } = makeFakeBackend();
    const controller = new AbReplayController({ createBackend: () => backend });
    controller.setTake(new Int16Array([8192, -8192]), 16_000);

    const run = controller.playActorThenMe(null);
    await vi.advanceTimersByTimeAsync(0);

    expect(controller.state).toEqual({ phase: "me", mode: "ab", hasTake: true });
    expect(plays).toHaveLength(1);
    plays[0].finish();
    await run;
    expect(controller.state).toEqual({ phase: "idle", mode: null, hasTake: true });
  });

  test("playMe replays only the learner take and supports mid-playback stop", async () => {
    const { backend, plays } = makeFakeBackend();
    const controller = new AbReplayController({ createBackend: () => backend });
    controller.setTake(new Float32Array([0.5, -0.5]), 16_000);

    const run = controller.playMe();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.state).toEqual({ phase: "me", mode: "me", hasTake: true });
    expect(plays).toHaveLength(1);

    controller.stop();
    await run;
    expect(plays[0].signal.aborted).toBe(true);
    expect(controller.state).toEqual({ phase: "idle", mode: null, hasTake: true });
  });

  test("clearTake and dispose abort active playback, zero buffers, and close backend", async () => {
    const { backend, plays, createdBuffers, close } = makeFakeBackend();
    const controller = new AbReplayController({ createBackend: () => backend });
    controller.setTake(new Float32Array([0.7, -0.7]), 16_000);

    const run = controller.playMe();
    await vi.advanceTimersByTimeAsync(0);
    expect(createdBuffers).toHaveLength(1);
    expect(createdBuffers[0].data[0]).toBeCloseTo(0.7, 5);

    controller.dispose();
    await run;
    expect(plays[0].signal.aborted).toBe(true);
    expect(Array.from(createdBuffers[0].data)).toEqual([0, 0]);
    expect(controller.state).toEqual({ phase: "idle", mode: null, hasTake: false });
    expect(close).toHaveBeenCalledOnce();
  });

  test("degrades safely when AudioContext backend is unavailable", async () => {
    const controller = new AbReplayController({ createBackend: () => null });
    controller.setTake(new Float32Array([0.1, 0.2]), 16_000);
    await expect(controller.playActorThenMe(new Uint8Array([1]).buffer)).resolves.toBeUndefined();
    await expect(controller.playMe()).resolves.toBeUndefined();
    expect(controller.state).toEqual({ phase: "idle", mode: null, hasTake: true });
  });
});
