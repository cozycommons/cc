import type { LaneLevels, Line, LineResult, LineState } from "../contracts/levels.ts";
import type { ReadingMode } from "../contracts/words.ts";
import { addDays } from "./days.ts";

/** Named by what people do back. Learners see the name and a picture, never the number. */
export const levelNames = [
  "Starting Out",
  "They Answer You",
  "They Feed You",
  "They Send You",
  "They Tell You Things",
  "They Ask You",
  "They Forget",
] as const;
export const levelName = (level: number) => levelNames[Math.max(0, Math.min(levelNames.length - 1, level))];

export type Levels = Record<Line, LineResult>;

const known = ({ source }: LineResult) => source !== "unknown";

export type Route = "two_player" | "bridge" | "answer_back" | "re_tune" | "sound_first" | "guest";

export interface Plan {
  route: Route;
  /** A Bridge learner practises like this as well. */
  also: "answer_back" | "re_tune" | null;
  /** The level of new things to say. */
  missions: number;
  clips: number;
  tune: number;
  /** Null until the learner asks to read. */
  reading: number | null;
  /** The first lessons, by number in the lesson list. Null leaves the usual order. */
  lessons: { first: number | null; second: number | null };
}

export const MOST_MISSIONS = 5;
const CHILD_MISSIONS = 3;
const RE_TUNE_DAYS = 5;

/** Mouth may run one step ahead of Tune. Only a gap between two known lines counts. */
export const isAheadOfTune = ({ mouth, tune }: Levels) => known(mouth) && known(tune) && mouth.level >= tune.level + 2;

export function planOf(levels: Levels, check: Pick<NonNullable<LaneLevels["check"]>, "player" | "speaks_other"> | null): Plan {
  const { ear, mouth, tune, eyes } = levels;
  const child = check?.player === "child";
  const answerBack = known(ear) && ear.level >= mouth.level + 2;
  const leaning = answerBack ? "answer_back" : isAheadOfTune(levels) ? "re_tune" : null;
  const route: Route = child
    ? "two_player"
    : check?.speaks_other
      ? "bridge"
      : (leaning ?? (known(ear) && known(eyes) && eyes.level >= ear.level + 2 ? "sound_first" : "guest"));
  return {
    route,
    also: route === "bridge" ? leaning : null,
    missions: Math.min(mouth.level + 1, child ? CHILD_MISSIONS : MOST_MISSIONS),
    clips: Math.min(ear.level + 1, 6),
    tune: Math.min(tune.level + 1, 6),
    reading: child || !known(eyes) || eyes.note === "skipped" ? null : Math.min(eyes.level + 1, 6),
    lessons: {
      first: route === "answer_back" || (route === "bridge" && leaning === "answer_back") ? 6 : null,
      second: route === "bridge" ? 11 : null,
    },
  };
}

/**
 * New words wait while Mouth is more than one step ahead of Tune, for at most five days from the day the gap opened.
 * Nobody is held up for ever by a line that has stopped moving.
 */
export function newWordsWait(lines: LaneLevels["lines"], day: string): boolean {
  if (!isAheadOfTune(lines)) return false;
  const opened = [lines.mouth.changed_day, lines.tune.changed_day].sort()[1];
  return opened !== "" && day < addDays(opened, RE_TUNE_DAYS);
}

/**
 * Characters are hidden from someone who does not read, and readings from someone who does not need them.
 * A person who reads through their other language knows the characters and not these sounds, so they keep both.
 */
export function readingModeFor(eyes: LineResult, speaksOther = false): ReadingMode | null {
  if (!known(eyes)) return null;
  return eyes.level === 0 ? "reading" : eyes.level <= 2 || speaksOther ? "both" : "hanzi";
}

/** Clips play at normal speed for anyone who has caught one. */
export const clipSpeedFor = (clips: number | null): 0.75 | 1 => (clips === 1 ? 0.75 : 1);

/** The Mouth level that decides which stops are already known, or null when nobody has shown one. An old self-rating is not enough. */
export const shownMouth = (levels: Levels | null): number | null =>
  levels && known(levels.mouth) && levels.mouth.note !== "converted" ? levels.mouth.level : null;

/** One true sentence for the end of the check. */
export function sentenceFor(levels: Levels, plan: Plan): string {
  const { ear, mouth, eyes } = levels;
  if (plan.route === "two_player") return ear.level + mouth.level > 0 ? "You two already have a few words to play with." : "You two start together, from the first word.";
  if (plan.route === "answer_back" || plan.also === "answer_back") return "You follow more than you say. Your answers just need waking up.";
  if (plan.route === "re_tune" || plan.also === "re_tune") return "You have the words. We start with their tunes.";
  if (plan.route === "bridge") return "The language you have opens the door to this one.";
  if (plan.route === "sound_first") return "You read more than you hear. We start with sound.";
  if (mouth.level > 0) return doneWithPeople[mouth.level];
  if (known(ear) && ear.level > 0) return "You already catch some of what people say.";
  if (known(eyes) && eyes.level > 0) return "You can already read some of it.";
  return "You start with something small that people answer.";
}

const doneWithPeople = [
  "",
  "You can say a small thing and get an answer.",
  "You can sit at the table and be a good guest.",
  "You can go out and bring back what they need.",
  "You can say what happened and why.",
  "You can say no kindly, and give a reason.",
];

interface Bands {
  ear_band: number;
  tone_score: number;
  read_band: number;
  speak_band: number;
  summary: string;
}

const ONBOARDING = "Onboarding:";
const PER_COMFORT = 20;
const CHECKED_STEPS = 3;

/**
 * What the four old bands say. Band 1 was also what a skipped question left behind, so it says nothing.
 * Bands count from 1 and lines from 0, so a band 2 ear is Ear 1 and still gets clips of band 2 first.
 */
export function fromBands({ ear_band, tone_score, read_band, speak_band, summary }: Bands): Levels {
  const own = summary.startsWith(ONBOARDING);
  const band = (value: number, source: "measured" | "told"): LineResult => ({
    level: Math.max(0, value - 1),
    source: value > 1 ? source : "unknown",
    note: "converted",
  });
  const comfort = tone_score === speak_band * PER_COMFORT;
  return {
    // Two listening questions with one right answer each. Everything else was the learner's or a coach's word.
    ear: band(ear_band, own ? "measured" : "told"),
    mouth: speak_band === 1 && comfort ? { level: 0, source: "told", note: "converted" } : band(speak_band, "told"),
    // The old tone score was the speaking self-rating times twenty, so it never said anything about tones.
    tune:
      comfort || tone_score <= 0
        ? { level: 0, source: "unknown", note: "converted" }
        : { level: Math.round((tone_score / 100) * CHECKED_STEPS), source: "told", note: "converted" },
    eyes: band(read_band, "told"),
  };
}

/** The old row, for app versions and coaches that still read it. */
export function toBands({ ear, mouth, tune, eyes }: Levels): Omit<Bands, "summary"> {
  const band = ({ level }: LineResult) => Math.max(1, Math.min(4, level + 1));
  return {
    ear_band: band(ear),
    tone_score: known(tune) ? Math.min(100, Math.round((tune.level / CHECKED_STEPS) * 100)) : 0,
    read_band: band(eyes),
    speak_band: band(mouth),
  };
}

/** A coach or an older app saved bands. Lines that already agree keep what was measured. */
export function mergeBands(current: Levels, bands: Omit<Bands, "summary">): Partial<Levels> {
  const now = toBands(current);
  const told = (level: number): LineResult => ({ level, source: "told", note: "coach" });
  return {
    ...(bands.ear_band === now.ear_band ? {} : { ear: told(bands.ear_band - 1) }),
    ...(bands.speak_band === now.speak_band ? {} : { mouth: told(bands.speak_band - 1) }),
    // An older app still sends the speaking self-rating times twenty.
    ...(Math.round(bands.tone_score) === now.tone_score || bands.tone_score === bands.speak_band * PER_COMFORT
      ? {}
      : { tune: told(Math.round((bands.tone_score / 100) * CHECKED_STEPS)) }),
    ...(bands.read_band === now.read_band ? {} : { eyes: told(bands.read_band - 1) }),
  };
}

export const lineState = (result: LineResult, changed_day = ""): LineState => ({
  ...result,
  changed_day,
  next_level: null,
  next_day: null,
  reach_day: null,
  floor_day: null,
  revisit: [],
  mixed_until: null,
});
