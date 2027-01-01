import type { AvatarId } from "../../../src/contracts/table.ts";
import { starterLanguages, type StarterLanguage } from "../languages";
import type { AudiencePreset, ReadingMode, UserPrefsPatch, VoiceRef } from "../../../src/contracts/words.ts";
import type { LevelProfile, sproutApi } from "../api";

export type LaneChoice = StarterLanguage | "both";
export type LevelInput = Parameters<typeof sproutApi.saveLevelSet>[0];

export const presetNames: Record<AudiencePreset, string> = {
  adult: "Adult",
  kids: "Kid",
};

export interface Answers {
  lane: LaneChoice;
  preset: AudiencePreset;
  read: boolean[] | null;
  readingMode: ReadingMode | null;
  ear: { slow: boolean; natural: boolean } | null;
  comfort: number | null;
  voice: VoiceRef | null;
  avatar: AvatarId;
}

export function readBandOf(read: readonly boolean[]): number {
  const known = read.filter(Boolean).length;
  if (known === 0 || read.length === 0) return 1;
  return Math.min(4, Math.max(1, Math.round((known / read.length) * 4)));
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
  const lanes: StarterLanguage[] = answers.lane === "both" ? starterLanguages : [answers.lane];
  const levels: LevelInput[] = lanes.map((lane) => {
    const before = current[lane];
    return {
      lane,
      ear_band: answers.ear ? earBandOf(answers.ear) : (before?.ear_band ?? 1),
      tone_score: answers.comfort ? answers.comfort * 20 : (before?.tone_score ?? 0),
      read_band: answers.read ? readBandOf(answers.read) : (before?.read_band ?? 1),
      speak_band: answers.comfort ?? before?.speak_band ?? 1,
      summary: `Onboarding: ${presetNames[answers.preset]}`,
    };
  });
  const readingMode = answers.readingMode ?? (answers.read ? readingModeOf(answers.read) : null);
  const prefs: UserPrefsPatch = {
    audience_preset: answers.preset,
    onboarding_completed: true,
    avatar_id: answers.avatar,
    ...(answers.preset === "kids" ? { strictness: "gentle" as const } : {}),
    ...(readingMode ? { reading_mode: readingMode } : {}),
    ...(answers.voice ? { voice_ref: answers.voice } : {}),
  };
  return { levels, prefs };
}
