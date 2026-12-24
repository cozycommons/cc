import type { AvatarId } from "../../../src/contracts/table.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { Strictness } from "../../../src/contracts/speech.ts";
import type { AudiencePreset, ReadingMode, UserPrefsPatch, VoiceRef } from "../../../src/contracts/words.ts";
import type { LevelProfile, sproutApi } from "../api";

export type LaneChoice = LaneType | "both";
export type LevelInput = Parameters<typeof sproutApi.saveLevelSet>[0];

export const presetNames: Record<AudiencePreset, string> = {
  heritage: "Heritage / ABC",
  casual: "Casual / Family",
  kids: "Kids mode",
  zero: "From zero",
};

const presetDefaults: Record<AudiencePreset, { ear: number; speak: number; strictness: Strictness }> = {
  heritage: { ear: 3, speak: 2, strictness: "gentle" },
  casual: { ear: 2, speak: 1, strictness: "normal" },
  kids: { ear: 1, speak: 1, strictness: "gentle" },
  zero: { ear: 1, speak: 1, strictness: "gentle" },
};

export interface Answers {
  lane: LaneChoice;
  preset: AudiencePreset;
  read: boolean[] | null;
  readingMode: ReadingMode | null;
  ear: { slow: boolean; natural: boolean } | null;
  comfort: number | null;
  strictness: Strictness | null;
  voice: VoiceRef | null;
  avatar: AvatarId;
}

export function readBandOf(read: readonly boolean[]): number {
  return [1, 1, 2, 2, 3, 4][read.filter(Boolean).length] ?? 4;
}

export function readingModeOf(read: readonly boolean[]): ReadingMode {
  const known = read.filter(Boolean).length;
  return known === 0 ? "reading" : known === read.length ? "hanzi" : "both";
}

export function earBandOf({ slow, natural }: { slow: boolean; natural: boolean }): number {
  return 1 + (slow ? 1 : 0) + (natural ? 2 : 0);
}

export function voiceRefOf(samples: readonly number[]): VoiceRef | null {
  const sorted = samples.filter((hz) => hz >= 50 && hz <= 700).sort((a, b) => a - b);
  if (sorted.length < 10) return null;
  const at = (share: number) => Math.round(sorted[Math.round(share * (sorted.length - 1))]);
  return { medianHz: at(0.5), p10Hz: at(0.1), p90Hz: at(0.9) };
}

export function calibrate(answers: Answers, current: Record<string, LevelProfile | undefined>) {
  const preset = presetDefaults[answers.preset];
  const lanes: LaneType[] = answers.lane === "both" ? ["cantonese", "mandarin"] : [answers.lane];
  const levels: LevelInput[] = lanes.map((lane) => {
    const before = current[lane];
    return {
      lane,
      ear_band: answers.ear ? earBandOf(answers.ear) : (before?.ear_band ?? preset.ear),
      tone_score: answers.comfort ? answers.comfort * 20 : (before?.tone_score ?? 0),
      read_band: answers.read ? readBandOf(answers.read) : (before?.read_band ?? 1),
      speak_band: answers.comfort ?? before?.speak_band ?? preset.speak,
      summary: `Onboarding: ${presetNames[answers.preset]}`,
    };
  });
  const readingMode = answers.readingMode ?? (answers.read ? readingModeOf(answers.read) : null);
  const prefs: UserPrefsPatch = {
    audience_preset: answers.preset,
    heritage_tolerance: answers.preset === "heritage",
    strictness: answers.strictness ?? preset.strictness,
    onboarding_completed: true,
    avatar_id: answers.avatar,
    ...(readingMode ? { reading_mode: readingMode } : {}),
    ...(answers.voice ? { voice_ref: answers.voice } : {}),
  };
  return { levels, prefs };
}
