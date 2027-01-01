import { describe, expect, test } from "vitest";
import { copiedPair, countSyllables, voiceRefOf } from "./hear";

const RATE = 16_000;
const silence = (ms: number) => new Float32Array((RATE * ms) / 1000);

/** A buzzing voice that glides from one pitch to another, and swells once for each syllable. */
function voice(fromHz: number, toHz: number, ms: number, syllables = 1): Float32Array {
  const size = (RATE * ms) / 1000;
  let phase = 0;
  return Float32Array.from({ length: size }, (_, i) => {
    phase += (2 * Math.PI * (fromHz + (toHz - fromHz) * (i / size))) / RATE;
    const swell = Math.sin(Math.PI * ((i / size) * syllables % 1));
    return 0.3 * swell * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase));
  });
}

function join(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const say = (first: Float32Array, second: Float32Array, gapMs = 250) => join(silence(200), first, silence(gapMs), second, silence(200));
const copied = (pcm: Float32Array, lane: "cantonese" | "mandarin") => copiedPair(pcm, RATE, lane);
/** Loud but without a pitch, like the creak at the bottom of a falling word. */
function creak(ms: number): Float32Array {
  let seed = 7;
  return Float32Array.from({ length: (RATE * ms) / 1000 }, () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return (seed / 1_073_741_824 - 1) * 0.3;
  });
}

describe("counting syllables", () => {
  test("silence is none, and each swell of the voice is one", () => {
    expect(countSyllables(silence(1_500), RATE)).toBe(0);
    for (const count of [2, 4, 7]) {
      const heard = countSyllables(join(silence(200), voice(200, 190, count * 220, count), silence(200)), RATE);
      expect(heard).toBeGreaterThanOrEqual(count);
      expect(heard).toBeLessThanOrEqual(count + 1);
    }
  });

  test("a bare word is not enough for a whole sentence", () => {
    expect(countSyllables(join(silence(200), voice(200, 190, 440, 2), silence(900)), RATE)).toBeLessThan(4);
  });
});

describe("copying the first pair", () => {
  const [level, rising, falling] = [voice(220, 220, 350), voice(170, 230, 350), voice(240, 160, 350)];

  test("Cantonese goes from level to rising, and Mandarin from level to falling", () => {
    expect(copied(say(level, rising), "cantonese")).toBe("yes");
    expect(copied(say(level, falling), "mandarin")).toBe("yes");
  });

  test("the same tune twice, or the pair backwards, is a miss", () => {
    expect(copied(say(level, level), "cantonese")).toBe("no");
    expect(copied(say(rising, level), "cantonese")).toBe("no");
    expect(copied(say(level, level), "mandarin")).toBe("no");
    expect(copied(say(falling, level), "mandarin")).toBe("no");
  });

  test("when it cannot tell, nothing is held against the learner", () => {
    const slight = [voice(200, 215, 350), voice(200, 186, 350)];
    expect(copied(say(level, slight[0]), "cantonese")).toBe("unasked");
    expect(copied(say(level, slight[1]), "mandarin")).toBe("unasked");
    expect(copied(say(voice(220, 220, 110), voice(220, 220, 110)), "cantonese")).toBe("unasked");
    expect(copied(join(silence(200), voice(200, 200, 700), silence(200)), "mandarin")).toBe("unasked");
    expect(copied(say(level, join(voice(220, 216, 200), creak(200))), "mandarin")).toBe("unasked");
  });

  test("a second word that starts far lower is not called the same tune, even when it hardly rises", () => {
    expect(copied(say(voice(258, 252, 350), voice(190, 160, 350)), "cantonese")).toBe("unasked");
  });

  test("a quiet voice is copied as well as a loud one", () => {
    const faint = (pcm: Float32Array) => pcm.map((value) => value * 0.04);
    expect(copied(faint(say(level, rising)), "cantonese")).toBe("yes");
    expect(copied(faint(say(level, falling)), "mandarin")).toBe("yes");
  });

  test("a deep voice passes the same way, and silence says nothing", () => {
    expect(copied(say(voice(110, 110, 350), voice(120, 80, 350)), "mandarin")).toBe("yes");
    expect(copied(silence(1_000), "mandarin")).toBe("unasked");
  });
});

test("a voice range needs enough sound to mean anything", () => {
  expect(voiceRefOf(Array.from({ length: 21 }, (_, i) => 180 + i))).toEqual({ medianHz: 190, p10Hz: 182, p90Hz: 198 });
  expect(voiceRefOf([200, 200])).toBeNull();
});
