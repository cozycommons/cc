import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AsrScore,
  CONTOUR_POINTS,
  decodeSpeechFrame,
  ToneCoachResult,
  type ContourScore,
  type SpeechTarget,
} from "../../../src/contracts/speech.ts";
import { checkTurn } from "./checkTurn";
import { mergeToneCoach, passes } from "./toneCoach";

const turnId = "10000000-0000-4000-8000-000000000001";
type Match = AsrScore["syllables"][number]["match"];
type Tune = ContourScore["syllables"][number]["match"];

function targetOf(count: number, patch: Partial<SpeechTarget> = {}, asrOk = true): SpeechTarget {
  return {
    turnId, lane: "cantonese", text: "識", strictness: "normal", heritageTolerance: false, sampleRate: 16000,
    syllables: Array.from({ length: count }, () => ({ char: "識", reading: "sik1", tone: 1, asrOk })),
    ...patch,
  };
}

function asrOf(rows: { match: Match; heardChar?: string; heardReading?: string; homophone?: boolean }[]): AsrScore {
  return AsrScore.parse({
    turnId, heard: "", latencyMs: 60,
    syllables: rows.map(({ match, heardChar = null, heardReading = null, homophone = false }, index) => ({
      index, match, heardChar, heardReading, homophone, startMs: null, endMs: null,
    })),
  });
}

function tuneOf(rows: Tune[], heightSt = 4, slopeSt = 0): ContourScore {
  const none = Array.from({ length: CONTOUR_POINTS }, () => null);
  return {
    turnId,
    syllables: rows.map((match, index) => ({ index, match, reference: "canonical", heightSt, slopeSt, learnerSt: none, referenceSt: none })),
  };
}

const one = (asr: Parameters<typeof asrOf>[0][number] | null, tune: Tune, patch: Partial<SpeechTarget> = {}, asrOk = true) => {
  const padding = { match: "exact" as const };
  const result = mergeToneCoach(targetOf(2, patch, asrOk), asr && asrOf([asr, padding]), tuneOf([tune, "match"]));
  return ToneCoachResult.parse(result).syllables[0];
};

describe("merging the two layers", () => {
  test("a homophone is right and says why", () => {
    expect(one({ match: "exact", heardChar: "色", heardReading: "sik1", homophone: true }, "match")).toMatchObject({
      verdict: "green", homophone: true, note: "accepted: heard 色, same sound",
    });
  });

  test("the right sound with the wrong tone is amber", () => {
    expect(one({ match: "tone", heardChar: "食", heardReading: "sik6" }, "match")).toMatchObject({
      verdict: "amber", note: "識: you said tone 6, it's tone 1 (sik1)",
    });
  });

  test("a wrong or missing sound is red", () => {
    expect(one({ match: "sound", heardChar: "好", heardReading: "hou2" }, "match")).toMatchObject({ verdict: "red", note: "識: hou2 → sik1" });
    expect(one({ match: "missed" }, "unclear").verdict).toBe("red");
  });

  test("real pitch lowers a syllable the recognizer accepted, and unclear pitch does not", () => {
    expect(one({ match: "exact" }, "off")).toMatchObject({ verdict: "amber", note: "識: say it lower" });
    expect(one({ match: "exact" }, "unclear").verdict).toBe("green");
  });

  test("reads tone marks in Pinyin", () => {
    const mandarin = { lane: "mandarin" as const, syllables: Array.from({ length: 2 }, () => ({ char: "買", reading: "mǎi", tone: 3, asrOk: true })) };
    expect(one({ match: "tone", heardChar: "賣", heardReading: "mài" }, "match", mandarin).note).toBe("買: you said tone 4, it's tone 3 (mǎi)");
  });

  test("heritage tolerance accepts 2/5 and 3/6 only", () => {
    const syllables = [{ char: "買", reading: "maai5", tone: 5, asrOk: true }, { char: "買", reading: "maai5", tone: 5, asrOk: true }];
    const say = (heardReading: string, heritageTolerance: boolean) =>
      one({ match: "tone", heardReading }, "match", { syllables, heritageTolerance }).verdict;
    expect(say("maai2", true)).toBe("green");
    expect(say("maai2", false)).toBe("amber");
    expect(say("maai6", true)).toBe("amber");
  });
});

describe("invariants over every combination", () => {
  const matches: (Match | null)[] = ["exact", "tone", "sound", "missed", null];
  const tunes: Tune[] = ["match", "off", "unclear"];
  const cases = matches.flatMap((match) => tunes.flatMap((tune) => [true, false].map((asrOk) => ({ match, tune, asrOk }))));

  test("counts always add up, and a syllable missed on the actor is never red", () => {
    for (const a of cases) {
      for (const b of cases) {
        if ((a.match === null) !== (b.match === null)) continue;
        const target = targetOf(2);
        target.syllables = [a, b].map(({ asrOk }) => ({ char: "識", reading: "sik1", tone: 1, asrOk }));
        const asr = a.match && b.match ? asrOf([{ match: a.match }, { match: b.match }]) : null;
        const result = ToneCoachResult.parse(mergeToneCoach(target, asr, tuneOf([a.tune, b.tune])));
        expect(result.green + result.amber + result.red + result.unclear).toBe(2);
        expect(result.syllables.some((row) => !row.asrOk && row.verdict === "red")).toBe(false);
        if (!asr) expect(result.red).toBe(0);
        if (result.accuracy === 0) expect(result.amber + result.red).toBeGreaterThan(0);
      }
    }
  });

  test("silence is unclear with no accuracy, never 0%", () => {
    const result = mergeToneCoach(targetOf(3), asrOf([{ match: "missed" }, { match: "missed" }, { match: "missed" }]), tuneOf(["unclear", "unclear", "unclear"]));
    expect(ToneCoachResult.parse(result)).toMatchObject({ unclear: 3, accuracy: null });
    expect(passes(result, "gentle")).toBe(false);
  });

  test("offline checks the tune and says so", () => {
    expect(mergeToneCoach(targetOf(3), null, tuneOf(["match", "off", "unclear"]))).toMatchObject({
      mode: "tune_only", green: 1, amber: 1, red: 0, unclear: 1, accuracy: 0.5,
    });
  });

  test("stricter settings ask for more", () => {
    const result = mergeToneCoach(targetOf(10), asrOf(Array.from({ length: 10 }, (_, i) => ({ match: i < 7 ? "exact" : "tone" }) as const)), tuneOf(Array.from({ length: 10 }, (): Tune => "match")));
    expect([passes(result, "gentle"), passes(result, "normal"), passes(result, "strict")]).toEqual([true, false, false]);
  });
});

describe("checking a turn", () => {
  afterEach(() => vi.unstubAllGlobals());
  const pcm = Float32Array.from({ length: 16_000 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / 16_000));
  const turn = (samples = pcm) => ({ target: targetOf(2), pcm: samples, nativeF0: null, voice: null, signal: new AbortController().signal });

  test("sends the frame and merges the answer", async () => {
    const fetched = vi.fn(async (_path: string, init: RequestInit) => {
      expect(decodeSpeechFrame(init.body as Uint8Array).pcm.length).toBe(16_000);
      return Response.json(asrOf([{ match: "exact" }, { match: "sound" }]));
    });
    vi.stubGlobal("fetch", fetched);
    expect((await checkTurn(turn(), true))?.result).toMatchObject({ mode: "full", green: 1, red: 1 });
    expect(fetched).toHaveBeenCalledOnce();
  });

  test.each([
    ["coach_offline", 503], ["coach_timeout", 504], ["rate_limited", 429],
  ])("falls back to the tune on %s", async (detail, status) => {
    vi.stubGlobal("fetch", async () => Response.json({ detail }, { status }));
    expect((await checkTurn(turn(), true))?.result.mode).toBe("tune_only");
  });

  test("ignores an answer for another turn and does not call an offline coach", async () => {
    const other = { ...asrOf([{ match: "sound" }, { match: "sound" }]), turnId: "20000000-0000-4000-8000-000000000001" };
    const fetched = vi.fn(async () => Response.json(other));
    vi.stubGlobal("fetch", fetched);
    expect((await checkTurn(turn(), true))?.result.mode).toBe("tune_only");
    await checkTurn(turn(), false);
    expect(fetched).toHaveBeenCalledOnce();
  });

  test("silence is not scored", async () => {
    expect(await checkTurn(turn(new Float32Array(16_000)), false)).toBeNull();
  });
});
