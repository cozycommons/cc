import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const source = readFileSync("frontend/public/pcm-worklet.js", "utf8");

interface Message { time: number; pcm: Float32Array }
interface Processor { process(inputs: Float32Array[][]): boolean; port: { onmessage: (() => void) | null } }

function capture(rate: number, input: Float32Array, channels = 1) {
  const messages: Message[] = [];
  let Registered: (new () => Processor) | null = null;
  class Base {
    port = { onmessage: null, postMessage: (message: Message) => messages.push(message) };
  }
  const scope = { currentTime: 0 };
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", "scope", source.replaceAll(/\bcurrentTime\b/g, "scope.currentTime"))(
    Base, (_name: string, type: new () => Processor) => { Registered = type; }, rate, scope,
  );
  if (!Registered) throw new Error("Nothing registered");
  const node = new (Registered as new () => Processor)();
  for (let i = 0; i + 128 <= input.length; i += 128) {
    scope.currentTime = i / rate;
    node.process([Array.from({ length: channels }, () => input.slice(i, i + 128))]);
  }
  const pcm = Float32Array.from(messages.flatMap((message) => [...message.pcm]));
  return { messages, pcm, node };
}

const sine = (hz: number, rate: number, seconds = 1) =>
  Float32Array.from({ length: rate * seconds }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate));
const rms = (pcm: Float32Array) => Math.sqrt(pcm.reduce((sum, value) => sum + value * value, 0) / pcm.length);

describe("pcm-worklet", () => {
  test.each([16_000, 24_000, 44_100, 48_000])("turns %i Hz into 20 ms frames at 16 kHz", (rate) => {
    const { messages, pcm } = capture(rate, sine(440, rate));
    expect(messages.every((message) => message.pcm.length === 320)).toBe(true);
    expect(pcm.length).toBeGreaterThan(15_300);
    const steady = pcm.slice(1600, 14_400);
    expect(rms(steady)).toBeCloseTo(0.3536, 2);
    const crossings = steady.filter((value, i) => i > 0 && value >= 0 && steady[i - 1] < 0).length;
    expect(crossings / (steady.length / 16_000)).toBeCloseTo(440, -1);
  });

  test("filters out sound above 8 kHz instead of folding it into speech", () => {
    expect(rms(capture(48_000, sine(11_000, 48_000)).pcm.slice(1600))).toBeLessThan(0.002);
  });

  test("stamps each frame with when it was heard", () => {
    const input = new Float32Array(48_000);
    input.fill(0.5, 24_000);
    const { messages } = capture(48_000, input);
    const onset = messages.flatMap(({ time, pcm }) => [...pcm].map((value, i) => ({ value, at: time + i / 16_000 }))).find(({ value }) => value > 0.25);
    expect(Math.abs((onset?.at ?? 0) - 0.5)).toBeLessThan(0.002);
    messages.slice(1).forEach((message, i) => expect(message.time - messages[i].time).toBeCloseTo(0.02, 5));
  });

  test("mixes channels, survives a missing input and stops when closed", () => {
    const { pcm, node } = capture(48_000, sine(440, 48_000), 2);
    expect(rms(pcm.slice(1600, 14_400))).toBeCloseTo(0.3536, 2);
    expect(node.process([[]])).toBe(true);
    node.port.onmessage?.();
    expect(node.process([[]])).toBe(false);
  });
});
