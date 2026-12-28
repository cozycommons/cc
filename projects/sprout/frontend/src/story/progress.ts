import { useCallback, useSyncExternalStore } from "react";
import { readStored, writeStored } from "../courseProgress";
import { lessonKey, lessonsFor } from "./lessons";
import type { Lesson, StoryLane } from "./types";

/** What the device remembers about one lesson in one language. */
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

export function dayOf(date = new Date()): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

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

export function useStoryProgress(userId: string | null) {
  const progress = useSyncExternalStore(subscribe, () => read(userId));
  const save = useCallback((key: string, patch: LessonRecord) => saveLesson(userId, key, patch), [userId]);
  return [progress, save] as const;
}

export type Door =
  /** A lesson was finished on an earlier day, and nobody has asked how the line went. */
  | { kind: "reply"; lesson: Lesson }
  /** Finished, with the line to try on a real person. `next` is the story after it. */
  | { kind: "tonight"; lesson: Lesson; next: Lesson | null }
  | { kind: "play"; lesson: Lesson };

/** What Home shows first: yesterday's question, tonight's line, or the next story. */
export function doorOf(lane: StoryLane, kids: boolean, progress: StoryProgress, today: string): Door | null {
  const mine = lessonsFor(lane, kids);
  const of = (lesson: Lesson) => progress[lessonKey(lesson, lane)] ?? {};
  const finished = mine
    .filter((lesson) => of(lesson).done !== undefined)
    .sort((a, b) => (of(b).done ?? "").localeCompare(of(a).done ?? ""));
  const owed = finished.find((lesson) => {
    const { done = today, reply, replyOn = today, waits = 0 } = of(lesson);
    if (done >= today) return false;
    return reply === undefined || (replyOn < done ? true : reply === "later" && replyOn < today && waits < MAX_WAITS);
  });
  if (owed) return { kind: "reply", lesson: owed };
  const next = mine.find((lesson) => of(lesson).done === undefined) ?? null;
  const [latest] = finished;
  if (latest && (of(latest).done === today || !next)) return { kind: "tonight", lesson: latest, next };
  return next ? { kind: "play", lesson: next } : null;
}
