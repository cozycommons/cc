import type {
  AsrScore,
  ContourScore,
  SpeechTarget,
  Strictness,
  SyllableVerdict,
  ToneCoachResult,
  Verdict,
} from "../../../src/contracts/speech.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { toneContourTargets } from "../pitch";

type AsrSyllable = AsrScore["syllables"][number];
type ContourSyllable = ContourScore["syllables"][number];

const PASS_ACCURACY: Record<Strictness, number> = { gentle: 0.6, normal: 0.8, strict: 0.9 };
const MIN_JUDGED = 1 / 3;
const HERITAGE_TONES = ["2 5", "3 6"];

const toneOf = (char: string, reading: string, lane: LaneType) => toneContourTargets([[char, reading]], lane)[0]?.tone;

function sameForHeritage(a: number | undefined, b: number): boolean {
  return a !== undefined && HERITAGE_TONES.includes([a, b].sort().join(" "));
}

function tuneTip({ heightSt, slopeSt }: ContourSyllable): string {
  const slope = slopeSt ?? 0;
  if (heightSt !== null && Math.abs(heightSt) > Math.abs(slope) / 2) return heightSt > 0 ? "say it lower" : "say it higher";
  return slope > 0 ? "end lower" : "end higher";
}

function judge(
  syllable: SpeechTarget["syllables"][number],
  heard: AsrSyllable | undefined,
  tune: ContourSyllable | undefined,
  target: SpeechTarget,
  mode: ToneCoachResult["mode"],
): { verdict: Verdict; note: string } {
  const { char, reading, tone, asrOk } = syllable;
  const offTune = tune?.match === "off" ? { verdict: "amber" as const, note: `${char}: ${tuneTip(tune)}` } : null;
  if (mode === "tune_only") {
    return offTune ?? { verdict: tune?.match === "match" ? "green" : "unclear", note: "" };
  }

  const said = heard?.heardReading ?? null;
  const saidTone = said === null ? undefined : toneOf(char, said, target.lane);
  const tolerated =
    heard?.match === "tone" && target.heritageTolerance && target.lane === "cantonese" && sameForHeritage(saidTone, tone);
  if (heard?.match === "exact" || tolerated) {
    if (offTune) return offTune;
    const note = heard.homophone && heard.heardChar ? `accepted: heard ${heard.heardChar}, same sound` : "";
    return { verdict: "green", note };
  }
  if (!asrOk) return { verdict: "unclear", note: `${char}: hard to hear, even from the actor` };
  if (heard?.match === "tone") {
    const difference = saidTone === undefined ? "the tone is off" : `you said tone ${saidTone}`;
    return { verdict: "amber", note: `${char}: ${difference}, it's tone ${tone} (${reading})` };
  }
  return { verdict: "red", note: said === null ? `${char}: not heard` : `${char}: ${said} → ${reading}` };
}

export function mergeToneCoach(target: SpeechTarget, asr: AsrScore | null, contour: ContourScore): ToneCoachResult {
  const mode = asr ? "full" : "tune_only";
  const nothingHeard = asr !== null && asr.syllables.every((row) => row.match === "missed");
  const syllables = target.syllables.map((syllable, index): SyllableVerdict => {
    const heard = asr?.syllables.find((row) => row.index === index);
    const tune = contour.syllables.find((row) => row.index === index);
    return {
      index,
      char: syllable.char,
      reading: syllable.reading,
      heardReading: heard?.heardReading ?? null,
      homophone: heard?.match === "exact" && heard.homophone,
      asrOk: syllable.asrOk,
      ...(nothingHeard ? { verdict: "unclear" as const, note: "" } : judge(syllable, heard, tune, target, mode)),
    };
  });

  const count = (verdict: Verdict) => syllables.filter((syllable) => syllable.verdict === verdict).length;
  const [green, amber, red, unclear] = [count("green"), count("amber"), count("red"), count("unclear")];
  const judged = green + amber + red;
  return {
    turnId: target.turnId,
    mode,
    total: syllables.length,
    green,
    amber,
    red,
    unclear,
    accuracy: judged === 0 ? null : green / judged,
    syllables,
  };
}

export function passes(result: ToneCoachResult, strictness: Strictness): boolean {
  if (result.accuracy === null || result.total - result.unclear < result.total * MIN_JUDGED) return false;
  return result.accuracy >= PASS_ACCURACY[strictness];
}
