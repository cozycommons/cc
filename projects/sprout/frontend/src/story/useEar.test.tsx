import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MicFrame, MicHandlers } from "../speech/mic";
import { openListener } from "../onboarding/listener";
import { useEar, type Ear, type Heard } from "./useEar";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const RATE = 16_000;
const FRAME = 320;

/** A microphone fed by hand, one 20 ms frame at a time. */
const mic = vi.hoisted(() => ({ handlers: null as MicHandlers | null, kept: [] as Float32Array[] }));
vi.mock("../speech/mic", () => ({
  MIC_RATE: 16_000,
  MicSession: {
    open: async (handlers: MicHandlers) => {
      mic.handlers = handlers;
      const drop = () => void (mic.kept = []);
      return {
        now: 0,
        record: drop,
        discard: drop,
        close: drop,
        finish: () => {
          const pcm = Float32Array.from(mic.kept.flatMap((frame) => [...frame]));
          drop();
          return pcm;
        },
      };
    },
  },
}));
vi.mock("../clients/speech", () => ({ speechApi: { status: async () => ({ online: false }) } }));
vi.mock("../speech", () => ({ stopSpeaking: () => {} }));

function feed(pcm: Float32Array) {
  for (let at = 0; at + FRAME <= pcm.length; at += FRAME) {
    const frame = pcm.slice(at, at + FRAME);
    mic.kept.push(frame);
    const rms = Math.sqrt(frame.reduce((sum, value) => sum + value * value, 0) / FRAME);
    mic.handlers?.onFrame({ time: 0, pcm: frame, rms } satisfies MicFrame);
  }
}

const buzz = (ms: number, loud: number, hz = 180) =>
  Float32Array.from({ length: (RATE * ms) / 1000 }, (_, i) => loud * (Math.sin((2 * Math.PI * hz * i) / RATE) + 0.5 * Math.sin((4 * Math.PI * hz * i) / RATE)));
const still = (ms: number) => buzz(ms, 0);

let ear: Ear;
let root: Root;
function Probe() {
  ear = useEar();
  return null;
}

beforeEach(async () => {
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
});
afterEach(() => act(() => root.unmount()));

async function turn(...sounds: Float32Array[]): Promise<Heard> {
  let heard: Heard | null = null;
  await act(async () => {
    const waiting = ear.listen(3_000).then((result) => (heard = result));
    await new Promise((resolve) => setTimeout(resolve, 0));
    sounds.forEach(feed);
    await waiting;
  });
  return heard!;
}

describe("the story's ear", () => {
  test("silence is silence, and a voice is a voice", async () => {
    expect((await turn(still(3_400))).kind).toBe("silent");
    expect(await turn(buzz(600, 0.2), still(1_000))).toMatchObject({ kind: "heard", before: null });
  });

  test("a voice too faint for the loudness check is still heard", async () => {
    expect((await turn(still(400), buzz(600, 0.003), still(2_600))).kind).toBe("heard");
  });

  test("a voice that starts with the tap counts from its first moment", async () => {
    const heard = await turn(buzz(300, 0.3), buzz(300, 0.05), still(2_800));
    expect(heard).toMatchObject({ kind: "heard" });
    expect(heard.kind === "heard" && heard.peak).toBeGreaterThan(0.9);
  });

  test("one knock does not make a shout, and the next turn knows how loud this one was", async () => {
    const knock = still(20).fill(0.9);
    const first = await turn(still(400), knock, still(100), buzz(600, 0.02), still(1_000));
    expect(first.kind === "heard" && first.peak).toBeLessThan(0.3);
    const second = await turn(still(400), buzz(600, 0.04), still(1_000));
    expect(second.kind === "heard" && second.before).toBe(first.kind === "heard" ? first.peak : null);
  });
});

describe("the level check's ear", () => {
  const options = () => ({ startMs: 1_000, mostMs: 4_000, quietMs: 500, signal: new AbortController().signal });
  test("a faint voice counts as having begun, and silence does not", async () => {
    const listener = await openListener();
    const faint = listener.hear(options());
    feed(still(200));
    feed(buzz(500, 0.003));
    feed(still(600));
    expect((await faint).started).toBe(true);
    const silent = listener.hear(options());
    feed(still(1_200));
    expect((await silent).started).toBe(false);
  });
});
