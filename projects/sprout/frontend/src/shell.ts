import type { SpeechTarget, ToneCoachResult } from "../../src/contracts/speech.ts";
import type { CourseRef, F0Track, MediaRef } from "../../src/contracts/watch.ts";
import type { UserPrefs, UserPrefsPatch } from "../../src/contracts/words.ts";
import type { ScoredLanguage, StarterLanguage } from "./languages";

export interface ClipFocus {
  clipId: string;
  lineId?: string;
  patternId?: string;
}

export interface CourseTarget extends Partial<Pick<CourseRef, "lessonId" | "timestampSec">> {
  courseId?: string;
}

export type ShadowSyllable = SpeechTarget["syllables"][number] & { startMs?: number; endMs?: number };

export interface ShadowRequest {
  lane: ScoredLanguage;
  text: string;
  english: string;
  syllables: ShadowSyllable[];
  /** Set `libraryId` when the audio is not in the newest library with its label. */
  audio: { ref: MediaRef; leadMs: number; durationMs: number; libraryId?: string } | null;
  f0: F0Track | null;
  courseRefs?: CourseRef[];
  recall?: boolean;
  deviceVoice?: boolean;
  nodeIds?: string[];
  onResult?: (result: ToneCoachResult, passed: boolean) => void;
  onProgress?: () => void;
}

export interface ShellProps {
  lane: StarterLanguage;
  userId: string | null;
  prefs: UserPrefs;
  onPrefsChange: (patch: UserPrefsPatch) => Promise<void>;
  onOpenClip: (focus: ClipFocus) => void;
  onOpenCourseLesson: (target: CourseTarget) => void;
  onShadow: (request: ShadowRequest) => void;
  onStateChanged: () => Promise<void>;
}
