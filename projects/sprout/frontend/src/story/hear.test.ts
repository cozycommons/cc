import { afterEach, describe, expect, test, vi } from "vitest";
import { decodeSpeechFrame, type AsrScore } from "../../../src/contracts/speech.ts";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { tones } from "../tone/palette";
import { judge, rises, tooQuiet, whichOf, worthHearing } from "./hear";
import { waiter } from "./lessons/waiter";
import type { Dish, OrderBeat } from "./types";

const RATE = 16_000;
const LEVEL_ST = 2;

function voice(hzAt: (share: number) => number, ms: number): Float32Array {
  const out = new Float32Array(Math.round((ms * RATE) / 1000));
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    phase += (2 * Math.PI * hzAt(i / out.length)) / RATE;
    const edge = Math.min(1, i / (0.01 * RATE), (out.length - i) / (0.01 * RATE));
    for (let h = 1; h <= 6; h++) out[i] += (edge * 0.12 * Math.sin(h * phase)) / h;
  }
  return out;
}

/** A Mandarin line sung on the given tones, one syllable each, the way pitch.test.ts does it. */
function sing(spoken: readonly number[], baseHz = 180): Float32Array {
  const parts: Float32Array[] = [new Float32Array(RATE / 10)];
  for (const tone of spoken) {
    const chao = tones.mandarin[tone - 1].chao;
    const st = (share: number) => {
      const at = share * (chao.length - 1);
      const low = Math.min(chao.length - 1, Math.floor(at));
      return (chao[low] + ((chao[low + 1] ?? chao[low]) - chao[low]) * (at - low) - 3) * LEVEL_ST;
    };
    parts.push(voice((share) => baseHz * 2 ** (st(share) / 12), 250), new Float32Array(RATE / 20));
  }
  const out = new Float32Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((at, part) => (out.set(part, at), at + part.length), 0);
  return out;
}

const take = (pcm: Float32Array) => ({
  lane: "mandarin" as const,
  pcm,
  prefs: defaultUserPrefs,
  online: false,
  signal: new AbortController().signal,
});

const orders = waiter.story("mandarin").beats.filter((beat): beat is OrderBeat => beat.kind === "order");
const pairOf = (id: string) => orders.find((beat) => beat.dishes.some((dish) => dish.id === id))!.dishes;
const lines = (pair: readonly [Dish, Dish]) => [pair[0].line, pair[1].line] as const;

type PairName = "dumplings" | "soup" | "question";
const hears = (name: PairName, sung: Float32Array, wanted: 0 | 1, online = false) => whichOf(lines(pairOf(name)), wanted, { ...take(sung), online });

/** Noise and hum at a share of the voice, always the same. */
function inNoise(pcm: Float32Array, share: number): Float32Array {
  let seed = 7;
  let low = 0;
  return pcm.map((value, i) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    low = 0.95 * low + 0.3 * (seed / 1_073_741_824 - 1);
    return value + share * 0.12 * (low + 0.4 * Math.sin((2 * Math.PI * 50 * i) / RATE));
  });
}

describe("the waiter hears the tune", () => {
  test.each([
    ["dumplings", [3, 4, 2, 3], 0],
    ["a pillow", [3, 4, 4, 4], 1],
    ["soup", [3, 4, 1], 0],
    ["sugar", [3, 4, 2], 1],
  ] as const)("%s, whichever was meant", async (_, sung, said) => {
    const name = sung.length === 3 ? "soup" : "dumplings";
    for (const wanted of [0, 1] as const) expect(await hears(name, sing(sung), wanted)).toBe(said);
  });

  test("a question asked well is a question", async () => {
    expect(await hears("question", sing([2, 3, 4, 3]), 0)).toBe(0);
    expect(await hears("question", sing([2, 2, 2, 3]), 1)).toBe(1);
  });

  test("a slip in the middle of a line is never said out loud on the tune alone", async () => {
    expect(await hears("question", sing([2, 2, 2, 3]), 0)).not.toBe(1);
    expect(await hears("question", sing([2, 3, 4, 3]), 1)).not.toBe(0);
  });

  test("a deeper and a higher voice get the same dish", async () => {
    for (const hz of [110, 260]) {
      expect(await hears("dumplings", sing([3, 4, 4, 4], hz), 0)).toBe(1);
      expect(await hears("dumplings", sing([3, 4, 2, 3], hz), 0)).toBe(0);
    }
  });

  test("a quiet or noisy voice that said the right thing is never brought the other dish", async () => {
    const right = [["dumplings", [3, 4, 2, 3], 0], ["dumplings", [3, 4, 4, 4], 1], ["soup", [3, 4, 1], 0], ["soup", [3, 4, 2], 1], ["question", [2, 3, 4, 3], 0], ["question", [2, 2, 2, 3], 1]] as const;
    for (const [name, sung, wanted] of right) {
      const said = sing(sung);
      for (const heard of [said.map((value) => value * 0.03), inNoise(said, 0.2), inNoise(said, 0.6)]) {
        expect([wanted, "unclear"], `${name} ${sung}`).toContain(await hears(name, heard, wanted));
      }
    }
  });

  test("silence, a hum and a voice too low to follow are unclear, whatever was meant", async () => {
    for (const pcm of [new Float32Array(RATE), voice(() => 55, 900)]) {
      for (const wanted of [0, 1] as const) expect(await hears("dumplings", pcm, wanted)).toBe("unclear");
    }
    expect(await hears("dumplings", voice(() => 180, 900), 0)).not.toBe(1);
  });
});

const service = vi.hoisted(() => ({ score: vi.fn() }));
vi.mock("../clients/speech", () => ({ speechApi: service }));
afterEach(() => service.score.mockReset());

type Row = Pick<AsrScore["syllables"][number], "match" | "heardReading">;
/** The speech service answers with these rows, spread evenly over the voice. Without rows it fails. */
function serviceHears(rows: readonly Row[] | null) {
  service.score.mockImplementation(async (frame: Parameters<typeof decodeSpeechFrame>[0]): Promise<AsrScore> => {
    if (!rows) throw new Error("offline");
    return {
      turnId: decodeSpeechFrame(frame).target.turnId,
      heard: "",
      latencyMs: 40,
      syllables: rows.map((row, index) => ({ index, heardChar: null, homophone: false, startMs: 100 + index * 300, endMs: 350 + index * 300, ...row })),
    };
  });
}
const read = (readings: string, match: Row["match"] = "exact"): Row[] => readings.split(" ").map((heardReading) => ({ match, heardReading }));
const missed: Row = { match: "missed", heardReading: null };

describe("with the speech service listening", () => {
  test("it settles what the tune leaves open, but only for the dish that was meant", async () => {
    const mumble = voice(() => 180, 900);
    serviceHears(read("wǒ yào shuǐ jiǎo"));
    expect(await hears("dumplings", mumble, 0, true)).toBe(0);
    serviceHears(read("wǒ yào shuì jiào"));
    expect(await hears("dumplings", mumble, 0, true)).toBe("unclear");
  });

  test("when it hears what was meant, a tune that says otherwise is not enough", async () => {
    serviceHears(read("wǒ yào shuǐ jiǎo"));
    expect(await hears("dumplings", sing([3, 4, 4, 4]), 0, true)).toBe("unclear");
    serviceHears(read("wǒ yào shuì jiào"));
    expect(await hears("dumplings", sing([3, 4, 2, 3]), 0, true)).toBe("unclear");
  });

  test("when both hear the other dish, that is what he brings", async () => {
    serviceHears(read("wǒ yào shuì jiào"));
    expect(await hears("dumplings", sing([3, 4, 4, 4]), 0, true)).toBe(1);
    serviceHears(read("wǒ xiǎng wěn nǐ"));
    expect(await hears("question", sing([2, 2, 2, 3]), 0, true)).toBe(1);
  });

  test("a service that fails or hears nothing leaves the tune to decide", async () => {
    for (const rows of [null, [missed, missed, missed, missed]]) {
      serviceHears(rows);
      expect(await hears("dumplings", sing([3, 4, 2, 3]), 0, true)).toBe(0);
      expect(await hears("dumplings", sing([3, 4, 4, 4]), 0, true)).toBe(1);
    }
  });

  test("a syllable is marked only when the service and the tune both heard another tone", async () => {
    const [{ line }] = pairOf("soup");
    const marked = async (rows: readonly Row[] | null, sung: readonly number[]) => {
      serviceHears(rows);
      const prefs = { ...defaultUserPrefs, voice_ref: { medianHz: 180, p10Hz: 140, p90Hz: 230 } };
      const outcome = await judge(line, { ...take(sing(sung)), prefs, online: true });
      return outcome && worthHearing(outcome);
    };
    const [wo, yao, tang] = read("wǒ yào tāng");
    const falling = { match: "tone", heardReading: "tàng" } as const;
    expect(await marked([wo, yao, falling], [3, 4, 4])).toEqual([2]);
    expect(await marked([wo, yao, falling], [3, 4, 1])).toEqual([]);
    expect(await marked([wo, yao, tang], [3, 4, 4])).toEqual([]);
    // An accent changes the sound, and a missed word is not a wrong one.
    expect(await marked([wo, yao, { match: "sound", heardReading: "dàng" }], [3, 4, 4])).toEqual([]);
    expect(await marked([wo, yao, missed], [3, 4, 4])).toEqual([]);
    expect(await marked(null, [3, 4, 4])).toEqual([]);
  });
});

describe("a shout", () => {
  test("is measured against the learner's own voice when the phone hears faintly", () => {
    expect(tooQuiet({ peak: 0.6, before: 0.5 }, 0)).toBe(false);
    expect(tooQuiet({ peak: 0.1, before: null }, 0)).toBe(true);
    expect(tooQuiet({ peak: 0.1, before: 0.05 }, 0)).toBe(false);
    expect(tooQuiet({ peak: 0.2, before: 0.2 }, 0)).toBe(true);
    expect(tooQuiet({ peak: 0.2, before: null }, 0)).toBe(false);
  });

  test("is loud enough the second time, however it sounded", () => {
    expect(tooQuiet({ peak: 0.01, before: 0.5 }, 1)).toBe(false);
  });
});

describe("a speaking turn", () => {
  test("hears a voice and hears silence", async () => {
    const [{ line }] = pairOf("dumplings");
    expect(await judge(line, take(sing([3, 4, 2, 3])))).not.toBeNull();
    expect(await judge(line, take(new Float32Array(RATE)))).toBeNull();
  });

  test("notices an English question climbing at the end", () => {
    const join = (...parts: Float32Array[]) => Float32Array.from(parts.flatMap((part) => [...part]));
    const flat = (st: number, ms = 220) => voice(() => 180 * 2 ** (st / 12), ms);
    const climb = (from: number, to: number) => voice((share) => 180 * 2 ** ((from + (to - from) * share) / 12), 260);
    expect(rises(sing([4, 1, 2]))).toBe(true);
    expect(rises(join(flat(2), flat(-2), climb(-1, 5)))).toBe(true);
    expect(rises(sing([4, 1, 4]))).toBe(false);
    expect(rises(flat(0, 700))).toBe(false);
    // 下雨喔 said well: a low third tone, then a light syllable that sits higher without reaching the top.
    expect(rises(join(sing([4]), flat(-4), flat(1, 160)))).toBe(false);
    expect(rises(new Float32Array(RATE))).toBe(false);
    // A tracker that slips an octave at the end, and a voice that only wobbles, are not questions.
    expect(rises(join(flat(2), flat(-2), flat(-2, 130), flat(10, 100)))).toBe(false);
    expect(rises(join(flat(1), flat(-1), voice((share) => 180 * 2 ** (Math.sin(share * 12) / 12), 260)))).toBe(false);
  });
});
