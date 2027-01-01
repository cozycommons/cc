import { describe, expect, test } from "vitest";
import { ContourScore, type SpeechTarget, type Strictness } from "../../src/contracts/speech.ts";
import type { ScoredLanguage } from "./languages";
import { detectPitchHz, diagnoseSyllableTones, normalizePitchTrack, sampleContour, scoreContour, toneContourTargets, trackF0, type F0Track, type Span } from "./pitch";
import { segmentSyllables, spansFromAsr } from "./speech/spans";
import { tones } from "./tone/palette";
import phrasePacks from "../../src/data/phrase-packs.json";

const RATE = 16_000;
const LEVEL_ST = { cantonese: 1.7, mandarin: 2 };
const turnId = "10000000-0000-4000-8000-000000000001";

function voice(hzAt: (share: number) => number, ms: number, rate = RATE): Float32Array {
  const out = new Float32Array(Math.round((ms * rate) / 1000));
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    phase += (2 * Math.PI * hzAt(i / out.length)) / rate;
    const edge = Math.min(1, i / (0.01 * rate), (out.length - i) / (0.01 * rate));
    for (let h = 1; h <= 6; h++) out[i] += (edge * 0.12 * Math.sin(h * phase)) / h;
  }
  return out;
}

const join = (parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, part) => n + part.length, 0));
  parts.reduce((at, part) => (out.set(part, at), at + part.length), 0);
  return out;
};

function say(lane: ScoredLanguage, spoken: readonly number[], baseHz: number, flatten = false): { pcm: Float32Array; spans: Span[] } {
  const parts: Float32Array[] = [new Float32Array(RATE / 10)];
  const spans: Span[] = [];
  for (const [i, tone] of spoken.entries()) {
    const chao = tones[lane][tone - 1].chao;
    const st = (share: number) => {
      const at = share * (chao.length - 1);
      const low = Math.min(chao.length - 1, Math.floor(at));
      const level = chao[low] + ((chao[low + 1] ?? chao[low]) - chao[low]) * (at - low);
      return flatten ? 0 : (level - 3) * LEVEL_ST[lane];
    };
    spans.push({ startMs: 100 + i * 300, endMs: 350 + i * 300 });
    parts.push(voice((share) => baseHz * 2 ** (st(share) / 12), 250), new Float32Array(RATE / 20));
  }
  return { pcm: join(parts), spans };
}

function targetFor(lane: ScoredLanguage, wanted: readonly number[], strictness: Strictness = "normal", heritageTolerance = false): SpeechTarget {
  return {
    turnId, lane, text: "試", strictness, heritageTolerance, sampleRate: 16000,
    syllables: wanted.map((tone) => ({ char: "試", reading: `si${tone}`, tone, asrOk: true })),
  };
}

const matches = (score: ContourScore) => ContourScore.parse(score).syllables.map((row) => row.match);
const pitched = (track: F0Track) => track.st10.filter((value): value is number => value !== null);

describe("trackF0", () => {
  test.each([75, 90, 140, 220, 330, 460, 550, 680])("follows a %i Hz voice", (hz) => {
    const track = trackF0(voice(() => hz, 600), RATE);
    expect(track.stepMs).toBe(10);
    expect(Math.abs(12 * Math.log2(track.refHz / hz))).toBeLessThan(0.2);
    expect(pitched(track).length).toBeGreaterThan(45);
    expect(Math.max(...pitched(track).map(Math.abs))).toBeLessThan(10);
  });

  test("follows a glide and works at 48 kHz", () => {
    for (const rate of [RATE, 48_000]) {
      const values = pitched(trackF0(voice((share) => 150 * 2 ** share, 800, rate), rate));
      expect(values[values.length - 1] - values[0]).toBeGreaterThan(95);
      expect(values.every((value, i) => i === 0 || value >= values[i - 1] - 3)).toBe(true);
    }
  });

  test("keeps gaps as null and hears nothing in silence or noise", () => {
    const track = trackF0(join([voice(() => 200, 300), new Float32Array(RATE * 0.2), voice(() => 200, 300)]), RATE);
    expect(track.st10.slice(33, 47).every((value) => value === null)).toBe(true);
    let seed = 1;
    const noise = Float32Array.from({ length: RATE }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.4);
    expect(pitched(trackF0(noise, RATE)).length).toBeLessThan(10);
    expect(pitched(trackF0(new Float32Array(RATE), RATE))).toEqual([]);
    expect(trackF0(new Float32Array(0), RATE).st10).toEqual([]);
  });

  test("Tone Mirror's detector now hears a child", () => {
    expect(detectPitchHz(voice(() => 550, 50, 48_000).slice(0, 2048), 48_000)).toBeCloseTo(550, -1);
    expect(detectPitchHz(new Float32Array(2048), 48_000)).toBeNull();
  });
});

describe("scoreContour on synthetic sweeps", () => {
  const sweeps: [ScoredLanguage, number[]][] = [["cantonese", [1, 2, 3, 4, 5, 6]], ["mandarin", [1, 2, 3, 4]]];

  for (const [lane, all] of sweeps) {
    test.each([110, 210, 420])(`every ${lane} tone matches itself at %i Hz, however strict`, (hz) => {
      const { pcm, spans } = say(lane, all, hz);
      for (const strictness of ["gentle", "normal", "strict"] as const) {
        expect(matches(scoreContour(trackF0(pcm, RATE), spans, targetFor(lane, all, strictness), null, null))).toEqual(all.map(() => "match"));
      }
    });
  }

  test.each([
    ["cantonese", 1, 4], ["cantonese", 4, 1], ["cantonese", 2, 4], ["cantonese", 1, 3], ["cantonese", 6, 1],
    ["mandarin", 1, 4], ["mandarin", 4, 2], ["mandarin", 2, 4], ["mandarin", 3, 1],
  ] as const)("%s tone %i said as tone %i is off", (lane, wanted, spoken) => {
    const rest = lane === "cantonese" ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 1];
    const { pcm, spans } = say(lane, [...rest, spoken], 200);
    const result = matches(scoreContour(trackF0(pcm, RATE), spans, targetFor(lane, [...rest, wanted]), null, null));
    expect(result).toEqual([...rest.map(() => "match"), "off"]);
  });

  test.each([
    ["mandarin", [1, 4, 2, 4, 1]],
    ["cantonese", [1, 4, 2, 1, 4]],
  ] as const)("a monotone %s voice is caught, and a level line is not", (lane, wanted) => {
    const { pcm, spans } = say(lane, wanted, 200, true);
    const track = trackF0(pcm, RATE);
    expect(matches(scoreContour(track, spans, targetFor(lane, wanted), null, null)).filter((match) => match === "off").length).toBeGreaterThanOrEqual(2);
    expect(matches(scoreContour(track, spans, targetFor("cantonese", [3, 3, 3, 3, 3]), null, null))).not.toContain("off");
  });

  test("gentle takes 3.5 semitones, normal and strict stop where another tone is closer", () => {
    const { pcm, spans } = say("cantonese", [3, 3, 3, 3, 3], 200);
    const track = trackF0(pcm, RATE);
    const lifted = (st: number) => ({ ...track, st10: track.st10.map((v, i) => (v !== null && i >= 130 ? v + st * 10 : v)) });
    const last = (st: number, strictness: Strictness) =>
      matches(scoreContour(lifted(st), spans, targetFor("cantonese", [3, 3, 3, 3, 3], strictness), null, null))[4];
    expect([last(1.6, "strict"), last(2, "strict")]).toEqual(["match", "unclear"]);
    expect([last(1.6, "normal"), last(2.3, "normal")]).toEqual(["match", "unclear"]);
    expect([last(3.3, "gentle"), last(3.8, "gentle")]).toEqual(["match", "off"]);
  });

  test("the actor's own contour wins when it is closer than the textbook tone", () => {
    const wanted = [1, 2, 3, 4, 5, 6];
    const spoken = [1, 2, 3, 4, 5, 1];
    const learner = say("cantonese", spoken, 150);
    const actor = say("cantonese", spoken, 260);
    const native = { track: trackF0(actor.pcm, RATE), spans: actor.spans };
    const score = (from: typeof native | null) =>
      scoreContour(trackF0(learner.pcm, RATE), learner.spans, targetFor("cantonese", wanted), from, null).syllables[5];
    expect(score(null).match).toBe("off");
    expect(score(native)).toMatchObject({ match: "match", reference: "actor" });
  });

  test("scores height on a short phrase only with a saved voice", () => {
    const { pcm, spans } = say("cantonese", [4, 4], 200);
    const target = targetFor("cantonese", [1, 1]);
    const track = trackF0(pcm, RATE);
    const without = scoreContour(track, spans, target, null, null).syllables[0];
    const saved = scoreContour(track, spans, target, null, { medianHz: 200, p10Hz: 165, p90Hz: 242 }).syllables[0];
    expect(without).toMatchObject({ heightSt: null, match: "unclear" });
    expect(saved.match).toBe("off");
    expect(saved.heightSt).toBeLessThan(-4);
  });

  test.each(["cantonese", "mandarin"] as const)("another %s tone never passes as the one asked for", (lane) => {
    const count = tones[lane].filter(({ chao }) => chao.length > 1).length;
    const frame = [1, 4, 2, 1, 4];
    for (let spoken = 1; spoken <= count; spoken++) {
      const { pcm, spans } = say(lane, [...frame, spoken], 200);
      const track = trackF0(pcm, RATE);
      for (let wanted = 1; wanted <= count; wanted++) {
        const last = matches(scoreContour(track, spans, targetFor(lane, [...frame, wanted]), null, null))[5];
        if (spoken === wanted) expect(last, `${wanted}`).toBe("match");
        else expect(last, `${spoken} for ${wanted}`).not.toBe("match");
      }
    }
  });

  test("heritage tolerance accepts merged tones 2/5 and 3/6", () => {
    const { pcm, spans } = say("cantonese", [1, 3, 4, 6, 5, 5], 200);
    const track = trackF0(pcm, RATE);
    const wanted = [1, 3, 4, 6, 5, 2];
    expect(matches(scoreContour(track, spans, targetFor("cantonese", wanted, "strict"), null, null))[5]).not.toBe("match");
    expect(matches(scoreContour(track, spans, targetFor("cantonese", wanted, "strict", true), null, null))[5]).toBe("match");
  });

  test("a third tone before another may rise, and a neutral tone is never off", () => {
    const { pcm, spans } = say("mandarin", [2, 3, 1, 4, 1], 200);
    const result = matches(scoreContour(trackF0(pcm, RATE), spans, targetFor("mandarin", [3, 3, 1, 4, 5]), null, null));
    expect(result.slice(0, 4)).toEqual(["match", "match", "match", "match"]);
    expect(result[4]).toBe("unclear");
  });

  test("missing spans and unvoiced syllables are unclear and keep their gaps", () => {
    const { pcm, spans } = say("cantonese", [1, 2, 3, 4], 200);
    const track = trackF0(pcm, RATE);
    const score = scoreContour(track, [...spans.slice(0, 3), null], targetFor("cantonese", [1, 2, 3, 4]), null, null);
    expect(score.syllables[3]).toMatchObject({ match: "unclear", heightSt: null, slopeSt: null });
    expect(score.syllables[3].learnerSt.every((value) => value === null)).toBe(true);
    const holey: F0Track = { stepMs: 10, refHz: 200, st10: Array.from({ length: 30 }, (_, i) => (i > 12 && i < 18 ? null : 0)) };
    expect(sampleContour(holey, { startMs: 0, endMs: 300 })).toContain(null);
  });
});

describe("syllable spans", () => {
  test("finds syllables from pitch alone", () => {
    const wanted = [1, 4, 2, 6, 1, 3];
    const { pcm, spans } = say("cantonese", wanted, 200);
    const found = segmentSyllables(trackF0(pcm, RATE), "cantonese", wanted.map((tone) => ({ tone })));
    found.forEach((span, i) => {
      expect(Math.abs((span?.startMs ?? Infinity) - spans[i].startMs)).toBeLessThanOrEqual(60);
    });
  });

  test("returns nothing when there is too little voice", () => {
    expect(segmentSyllables(trackF0(new Float32Array(RATE), RATE), "cantonese", [{ tone: 1 }])).toEqual([null]);
  });

  test("fills a missing end from the next syllable and skips missed ones", () => {
    const track: F0Track = { stepMs: 10, refHz: 200, st10: Array.from({ length: 100 }, () => 0) };
    const row = (index: number, match: "exact" | "missed", startMs: number | null, endMs: number | null = null) =>
      ({ index, match, heardChar: null, heardReading: null, homophone: false, startMs, endMs });
    const asr = { turnId, heard: "", latencyMs: 1, syllables: [row(0, "exact", 100), row(1, "missed", null), row(2, "exact", 400, 600), row(3, "exact", 700)] };
    expect(spansFromAsr(asr, targetFor("cantonese", [1, 1, 1, 1]), track)).toEqual([
      { startMs: 100, endMs: 400 }, null, { startMs: 400, endMs: 600 }, { startMs: 700, endMs: 1000 },
    ]);
  });
});

describe("tone mirror tips", () => {
  const packs = phrasePacks.packs.flatMap(({ items }) => items);
  const mirrored = (lane: ScoredLanguage, units: [string, string][], stPerLevel: number, sayAs = (tone: number) => tone, lasts: (index: number) => number = () => 1) => {
    const targets = toneContourTargets(units, lane);
    const track = targets.flatMap((target, i) => {
      const start = targets.slice(0, i).reduce((sum, _, before) => sum + lasts(before), 0);
      const spoken = lane === "mandarin" && target.tone === 3 && targets[i + 1]?.tone === 3 ? 2 : target.tone;
      const chao = lane === "mandarin" && spoken === 3 ? [2, 1] : tones[lane][sayAs(spoken) - 1].chao;
      return Array.from({ length: 12 }, (_, k) => {
        const level = chao[0] + ((chao.at(-1) ?? chao[0]) - chao[0]) * (k / 11);
        return { t: start * 0.25 + k * 0.02 * lasts(i), hz: 180 * 2 ** ((level * stPerLevel) / 12) };
      });
    });
    return diagnoseSyllableTones(normalizePitchTrack(track), targets);
  };

  test.each([1.7, 2.5, 3])("a phrase said right gets no tip at %s semitones a level", (st) => {
    const wrong = packs.flatMap((item) => [
      ...mirrored("cantonese", item.canto_units as [string, string][], st),
      ...mirrored("mandarin", item.mando_units as [string, string][], st),
    ]);
    expect(wrong.map(({ message }) => message)).toEqual([]);
  });

  test("a falling tone said flat, and the first of two third tones, are judged as spoken", () => {
    const thanks: [string, string][] = [["謝", "xiè"], ["謝", "xiè"]];
    expect(mirrored("mandarin", thanks, 2)).toEqual([]);
    expect(mirrored("mandarin", thanks, 2, () => 1).map(({ status }) => status)).toEqual(["flat", "flat"]);
    expect(mirrored("mandarin", [["你", "nǐ"], ["好", "hǎo"]], 2)).toEqual([]);
  });

  test("a phrase said right gets no tip when a light last syllable is short", () => {
    const say: [string, string][] = [["你", "nǐ"], ["說", "shuō"], ["什", "shén"], ["麼", "me"]];
    expect(mirrored("mandarin", say, 2, undefined, (i) => (i === 3 ? 0.5 : 1))).toEqual([]);
  });

  test("syllables of uneven length are not taken for wrong tones", () => {
    const lengths = [0.7, 1.2, 0.9, 1.3, 0.8];
    const wrong = packs.flatMap((item) => [0, 1, 2, 3, 4].flatMap((turn) => [
      ...mirrored("cantonese", item.canto_units as [string, string][], 2, undefined, (i) => lengths[(i + turn) % 5]),
      ...mirrored("mandarin", item.mando_units as [string, string][], 2, undefined, (i) => lengths[(i + turn) % 5]),
    ]));
    expect(wrong.map(({ message }) => message)).toEqual([]);
  });

  test.each([0.1, 0.02])("level notes with a jump between them are not taken for moving tones, %s seconds apart", (gap) => {
    const notes = (units: [string, string][], hz: number[]) =>
      diagnoseSyllableTones(
        normalizePitchTrack(hz.flatMap((note, i) => Array.from({ length: 12 }, (_, k) => ({ t: i * (0.22 + gap) + k * 0.02, hz: note })))),
        toneContourTargets(units, "mandarin"),
      ).map(({ char, status }) => `${char} ${status}`);
    expect(notes([["謝", "xiè"], ["謝", "xiè"]], [200, 180])).toEqual(["謝 flat", "謝 flat"]);
    expect(notes([["明", "míng"], ["天", "tiān"]], [180, 200])).toContain("明 flat");
  });

  test("a phrase said on one note is still caught", () => {
    const say: [string, string][] = [["你", "nǐ"], ["說", "shuō"], ["什", "shén"], ["麼", "me"]];
    expect(mirrored("mandarin", say, 2, () => 1).length).toBeGreaterThan(0);
  });
});
