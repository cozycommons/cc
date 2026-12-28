import { describe, expect, test } from "vitest";
import { trackF0 } from "../pitch";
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

const say = (first: Float32Array, second: Float32Array, gapMs = 250) => trackF0(join(silence(200), first, silence(gapMs), second, silence(200)), RATE);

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
    expect(copiedPair(say(level, rising), "cantonese")).toBe("yes");
    expect(copiedPair(say(level, falling), "mandarin")).toBe("yes");
  });

  test("the same tune twice, or the pair backwards, is a miss", () => {
    expect(copiedPair(say(level, level), "cantonese")).toBe("no");
    expect(copiedPair(say(rising, level), "cantonese")).toBe("no");
    expect(copiedPair(say(level, level), "mandarin")).toBe("no");
    expect(copiedPair(say(falling, level), "mandarin")).toBe("no");
  });

  test("a deep voice passes the same way, and silence says nothing", () => {
    expect(copiedPair(say(voice(110, 110, 350), voice(120, 80, 350)), "mandarin")).toBe("yes");
    expect(copiedPair(trackF0(silence(1_000), RATE), "mandarin")).toBe("unasked");
  });
});

test("a voice range needs enough sound to mean anything", () => {
  expect(voiceRefOf(Array.from({ length: 21 }, (_, i) => 180 + i))).toEqual({ medianHz: 190, p10Hz: 182, p90Hz: 198 });
  expect(voiceRefOf([200, 200])).toBeNull();
});
