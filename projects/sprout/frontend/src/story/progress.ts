import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { JourneyMarks, UserPrefs, UserPrefsPatch } from "../../../src/contracts/words.ts";
import { readStored, writeStored } from "../courseProgress";
import { storiesFor, storyKey } from "./catalog";
import { mergeStory, storyInMarks, withStoryMark } from "./marks";
import type { StoryCard, StoryLane } from "./types";

/** What is remembered about one lesson in one language. The shelf stays on the device, and the rest follows the learner. */
export interface LessonRecord {
  /** The local day it was last finished, as YYYY-MM-DD. */
  done?: string;
  /** The picture the learner picked for "What did they say back?". */
  reply?: string;
  replyOn?: string;
  /** How many times "Not yet" was picked. We stop asking after two. */
  waits?: number;
  shelf?: string[];
}

export type StoryProgress = Readonly<Record<string, LessonRecord>>;

const NAME = "story";
const MAX_WAITS = 2;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const text = (value: unknown) => (typeof value === "string" && value.length <= 40 ? value : undefined);
const day = (value: unknown) => (typeof value === "string" && DAY.test(value) ? value : undefined);

function recordOf(value: unknown): LessonRecord {
  if (!value || typeof value !== "object") return {};
  const { done, reply, replyOn, waits, shelf } = value as Record<string, unknown>;
  return {
    done: day(done),
    reply: text(reply),
    replyOn: day(replyOn),
    waits: typeof waits === "number" && Number.isInteger(waits) && waits > 0 ? waits : undefined,
    shelf: Array.isArray(shelf) ? shelf.filter((id): id is string => text(id) !== undefined).slice(0, 24) : undefined,
  };
}

export function loadStory(userId: string | null): StoryProgress {
  const stored = readStored(userId, NAME);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, recordOf(value)]));
}

const cache = new Map<string | null, StoryProgress>();
const listeners = new Set<() => void>();

function read(userId: string | null): StoryProgress {
  const known = cache.get(userId);
  if (known) return known;
  const loaded = loadStory(userId);
  cache.set(userId, loaded);
  return loaded;
}

export function saveLesson(userId: string | null, key: string, patch: LessonRecord): void {
  const before = read(userId);
  const next = { ...before, [key]: { ...before[key], ...patch } };
  cache.set(userId, next);
  writeStored(userId, NAME, next);
  listeners.forEach((listener) => listener());
}

/** For tests: forget what was read, so the next read comes from storage. */
export function forgetStory(): void {
  cache.clear();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The two copies together: this device's, and the one that follows the learner in their preferences. */
export function useStoryProgress(
  userId: string | null,
  prefs: Pick<UserPrefs, "journey_marks" | "onboarding_completed">,
  onPrefsChange: (patch: UserPrefsPatch) => Promise<void>,
) {
  const device = useSyncExternalStore(subscribe, () => read(userId));
  const { journey_marks: marks, onboarding_completed: ready } = prefs;
  const progress = useMemo(() => mergeStory(device, storyInMarks(marks)), [device, marks]);
  const latest = useRef({ progress, marks, ready, onPrefsChange });
  latest.current = { progress, marks, ready, onPrefsChange };

  /** Until the check is done or skipped the preferences may be the defaults, and writing them back would lose the road. */
  const send = useCallback((next: JourneyMarks) => {
    const now = latest.current;
    if (!now.ready) return;
    now.marks = next;
    void now.onPrefsChange({ journey_marks: next });
  }, []);

  const save = useCallback(
    (key: string, patch: LessonRecord) => {
      const record = { ...latest.current.progress[key], ...patch };
      saveLesson(userId, key, record);
      const next = withStoryMark(latest.current.marks, key, record);
      if (next !== latest.current.marks) send(next);
    },
    [userId, send],
  );

  // A story finished while offline is sent the next time Home opens.
  const sent = useRef("");
  useEffect(() => {
    const next = Object.entries(progress).reduce((all, [key, record]) => withStoryMark(all, key, record), marks);
    const wanted = JSON.stringify(next);
    if (next === marks || !ready || sent.current === wanted) return;
    sent.current = wanted;
    send(next);
  }, [progress, marks, ready, send]);

  return [progress, save] as const;
}

export interface Learner {
  lane: StoryLane;
  /** A child plays, with a grown-up. */
  kids: boolean;
  /** The level of new things to say, from the starting check. */
  missions: number;
}

/**
 * The story to play next, or null when none fits. Someone who can already do what a story teaches is not handed it.
 * A grown-up is not handed a child's game either. A child who knows a few words still gets the child's story: the road
 * at that level is mostly reading. All of them stay in the list.
 */
export function nextStory({ lane, kids, missions }: Learner, progress: StoryProgress): StoryCard | null {
  const fits = ({ level, audience }: StoryCard) =>
    kids ? (audience === "child" ? level + 1 : level === 1 ? level : 0) >= missions : audience === "adult" && level >= missions;
  return storiesFor(lane, kids).find((card) => fits(card) && progress[storyKey(card, lane)]?.done === undefined) ?? null;
}

export type Door =
  /** A story was finished on an earlier day, and nobody has asked how the line went. */
  | { kind: "reply"; story: StoryCard }
  /** Finished today, with the line to try on a real person. `next` is the story after it. */
  | { kind: "tonight"; story: StoryCard; next: StoryCard | null }
  | { kind: "play"; story: StoryCard };

/** What Home opens with: yesterday's question, tonight's line, or the next story. Null leaves the first place to today's bites. */
export function doorOf(learner: Learner, progress: StoryProgress, today: string): Door | null {
  const of = (card: StoryCard) => progress[storyKey(card, learner.lane)] ?? {};
  const finished = storiesFor(learner.lane, learner.kids)
    .filter((card) => of(card).done !== undefined)
    .sort((a, b) => (of(b).done ?? "").localeCompare(of(a).done ?? ""));
  const owed = finished.find((card) => {
    const { done = today, reply, replyOn = today, waits = 0 } = of(card);
    if (done >= today) return false;
    return reply === undefined || (replyOn < done ? true : reply === "later" && replyOn < today && waits < MAX_WAITS);
  });
  if (owed) return { kind: "reply", story: owed };
  const next = nextStory(learner, progress);
  const [latest] = finished;
  if (latest && of(latest).done === today) return { kind: "tonight", story: latest, next };
  return next && { kind: "play", story: next };
}

/** The words of every finished story, for the bites that use them again. */
export const wordsMet = (lane: StoryLane, progress: StoryProgress): string[] =>
  storiesFor(lane, false)
    .filter((card) => progress[storyKey(card, lane)]?.done !== undefined)
    .flatMap(({ words }) => (words[lane] ?? []).map(({ text }) => text));
