import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openMic } from "./openMic";

const stop = vi.fn();
const close = vi.fn(async () => {});
let allow: () => void;
let resume: () => Promise<void>;

beforeEach(() => {
  stop.mockClear();
  close.mockClear();
  resume = async () => {};
  const stream = new Promise((resolve) => { allow = () => resolve({ getTracks: () => [{ stop }] }); });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => stream } });
  vi.stubGlobal("AudioContext", class {
    state = "suspended";
    close = close;
    resume = () => resume().then(() => { this.state = "running"; });
    createAnalyser = () => ({ fftSize: 0 });
    createMediaStreamSource = () => ({ connect() {} });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("releases the microphone if the page moved on while permission was pending", async () => {
  const life = new AbortController();
  const opening = openMic(true, life.signal);
  life.abort();
  allow();
  await expect(opening).rejects.toThrow();
  expect(stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

test("fails instead of hanging when the browser never starts audio", async () => {
  vi.useFakeTimers();
  resume = () => new Promise(() => {});
  const opening = expect(openMic(true, new AbortController().signal)).rejects.toThrow("Audio needs a tap");
  allow();
  await vi.advanceTimersByTimeAsync(1_500);
  await opening;
  expect(stop).toHaveBeenCalledOnce();
});

test("hands over a running microphone", async () => {
  allow();
  const mic = await openMic(true, new AbortController().signal);
  expect(mic.context.state).toBe("running");
  expect(stop).not.toHaveBeenCalled();
  mic.close();
  expect(stop).toHaveBeenCalledOnce();
});
