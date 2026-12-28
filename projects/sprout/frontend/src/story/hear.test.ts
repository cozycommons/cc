import { describe, expect, test } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { tones } from "../tone/palette";
import { judge, rises, whichOf } from "./hear";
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

describe("the waiter hears the tune", () => {
  test.each([
    ["dumplings", [3, 4, 2, 3], 0],
    ["dumplings, every third tone said low", [3, 4, 3, 3], 0],
    ["a pillow", [3, 4, 4, 4], 1],
    ["soup", [3, 4, 1], 0],
    ["sugar", [3, 4, 2], 1],
    ["a question", [2, 3, 4, 3], 0],
    ["a very long pause", [2, 2, 2, 3], 1],
  ] as const)("%s", async (_, sung, brought) => {
    const pair = pairOf(sung.length === 3 ? "soup" : sung[0] === 2 ? "question" : "dumplings");
    expect(await whichOf(lines(pair), take(sing(sung)))).toBe(brought);
  });

  test("a deeper and a higher voice get the same dish", async () => {
    for (const hz of [110, 260]) {
      expect(await whichOf(lines(pairOf("dumplings")), take(sing([3, 4, 4, 4], hz)))).toBe(1);
      expect(await whichOf(lines(pairOf("dumplings")), take(sing([3, 4, 2, 3], hz)))).toBe(0);
    }
  });

  test("brings nothing for silence, and does not guess at a flat mumble", async () => {
    expect(await whichOf(lines(pairOf("dumplings")), take(new Float32Array(RATE)))).toBe("silent");
    expect(await whichOf(lines(pairOf("soup")), take(voice(() => 180, 900)))).not.toBe(1);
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
  });
});
