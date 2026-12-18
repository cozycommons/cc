import type { FridgeLibraryItem } from "./api";

export interface CatalogVideo {
  id: string;
  mediaId: string;
  title: string;
  seconds: number;
  bytes: number;
  fridgePath: string;
  thumbPath: string;
}

export interface CatalogPdf {
  id: string;
  title: string;
  kind?: string;
  pages?: number;
  bytes: number;
  fridgePath: string;
}

export interface CatalogLesson {
  id: string;
  title: string;
  order: number;
  unit?: number | null;
  unitTitle?: string;
  week?: number | null;
  sourceModule?: string;
  available?: boolean;
  videos: CatalogVideo[];
  pdfs?: CatalogPdf[];
}

export interface CatalogCourse {
  id: string;
  rank: number;
  title: string;
  fridgeLabel: string;
  pdfLabel?: string;
  lessons: CatalogLesson[];
}

export interface SproutFridgeCatalog {
  version: number;
  courses: CatalogCourse[];
}

export type StopState = "done" | "current" | "started" | "todo" | "unavailable";

export interface RoadmapStop {
  index: number;
  title: string;
  groupLabel: string;
  week?: number | null;
  kind?: "scene" | "lesson" | "intro";
  base?: string;
  n?: number;
  header?: string;
  lessons: CatalogLesson[];
  done: number;
  total: number;
  state: StopState;
}

export interface RoadmapGroup {
  label: string;
  week: number | null;
  n?: number | null;
  stops: RoadmapStop[];
}

export interface RoadmapCourseModel {
  course: CatalogCourse;
  groups: RoadmapGroup[];
  stops: RoadmapStop[];
  done: Map<string, boolean>;
  next: CatalogLesson | null;
  lessonsDone: number;
  lessonsTotal: number;
  percent: number;
  stopsDone: number;
  stopsTotal: number;
  stopPercent: number;
  videoCount: number;
}

export type LessonKind =
  | "listening"
  | "vocab"
  | "quiz"
  | "vocal"
  | "task"
  | "breakdown"
  | "video"
  | "page";

export type KindIcon = "headphones" | "list" | "quiz" | "mic" | "task" | "video" | "page";

export interface RoadPoint {
  stop: RoadmapStop;
  row: number;
  column: number;
  dip: boolean;
  x: number;
  y: number;
}

export interface RoadLine {
  key: string;
  d: string;
  done: boolean;
}

export interface RoadRow {
  reverse: boolean;
  cells: RoadPoint[];
}

export interface RoadLayoutResult {
  packed: boolean;
  per: number;
  cols: number;
}

export interface RoadRowsResult {
  tall: boolean;
  viewHeight: number;
  rows: RoadRow[];
  lines: RoadLine[];
}

// Exact regex from original Sprout dist/desk.js (`SCENE`).
const SCENE = /\s*\((Breakdown|Listening|Vocal Hacks?)\)\s*$/i;
const BREAKDOWN = /\(Breakdown\)/i;
const LISTENING = /\bintensive listening\b|\((?:intensive )?listening\)/i;
const CATALOG_LABEL_RE = /^sprout-catalog(?:-v\d+)?$/;

export function findCatalogLibrary(items: readonly FridgeLibraryItem[]): FridgeLibraryItem | null {
  const matches = items.filter((item) => CATALOG_LABEL_RE.test(item.label));
  if (matches.length === 0) return null;
  matches.sort((a, b) => Date.parse(b.published_at || "0") - Date.parse(a.published_at || "0"));
  return matches[0] ?? null;
}

// Matches original Sprout `shortCourse` (`dist/desk.js` / `packages/client-runtime/src/links.ts`).
export function shortCourse(title: string): string {
  if (/kickstarter/i.test(title)) return "Kickstarter";
  const parts = String(title).split(" - ");
  return parts[parts.length - 1] || title;
}

function isAvailable(lesson: CatalogLesson): boolean {
  return lesson.available !== false;
}

function isListening(lesson: CatalogLesson): boolean {
  return LISTENING.test(lesson.title);
}

// Exact `lessonNumber` from original Sprout `dist/desk.js`.
export function lessonNumber(title: string): number | null {
  if (/checkpoint/i.test(title)) return null;
  const lead = title.match(/^(\d+)\.(\d+)?\s/);
  if (lead) return Number(lead[1]);
  const tail = title.match(/(\d+)(?:\s+Vocabulary List)?\s*$/i);
  return tail ? Number(tail[1]) : null;
}

interface RawStop {
  title: string;
  week?: number | null;
  kind?: "scene" | "lesson" | "intro";
  base?: string;
  n?: number;
  header?: string;
  lessons: CatalogLesson[];
}

interface RawGroup {
  label: string;
  week: number | null;
  n?: number | null;
  stops: RawStop[];
}

// Exact `Desk.structure(course)` from original Sprout `dist/desk.js`.
export function structureCourse(course: CatalogCourse): { stops: RawStop[]; groups: RawGroup[] } {
  const lessons = [...course.lessons].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const stops: RawStop[] = [];
  const groups: RawGroup[] = [];

  if (lessons.some((l) => l.sourceModule)) {
    for (const l of lessons) {
      const mod = l.sourceModule || "Other";
      const last = stops[stops.length - 1];
      if (last && last.title === mod) {
        last.lessons.push(l);
      } else {
        stops.push({ title: mod, week: l.week, lessons: [l] });
      }
    }
    for (const s of stops) {
      const label =
        s.week === 0
          ? "Day 1–3"
          : typeof s.week === "number" && Number.isInteger(s.week)
            ? `Week ${s.week}`
            : "Bonus";
      const last = groups[groups.length - 1];
      if (last && last.label === label) {
        last.stops.push(s);
      } else {
        groups.push({
          label,
          week: typeof s.week === "number" && Number.isInteger(s.week) ? s.week : null,
          stops: [s],
        });
      }
    }
  } else {
    const chapter = /kickstarter/i.test(course.title) ? "Chapter" : "Lesson";
    let cur: RawStop | null = null;
    for (const l of lessons) {
      if (SCENE.test(l.title)) {
        const base = l.title.replace(SCENE, "").trim();
        if (!(cur && cur.kind === "scene" && cur.base === base)) {
          cur = { kind: "scene", base, title: base, lessons: [] };
          stops.push(cur);
        }
        cur.lessons.push(l);
        continue;
      }
      const n = lessonNumber(l.title);
      if (n !== null && !(cur && cur.kind === "lesson" && cur.n === n)) {
        cur = { kind: "lesson", n, title: "", lessons: [] };
        stops.push(cur);
      } else if (!cur) {
        cur = { kind: "intro", title: "Getting started", lessons: [] };
        stops.push(cur);
      }
      cur.lessons.push(l);
      if (cur.kind === "lesson" && !cur.header && /^\d+\.(\d+)?\s/.test(l.title)) {
        cur.header = l.title
          .replace(/^\d+\.(\d+)?\s+/, "")
          .replace(/\s*\((Part \d+|Practice)\)\s*$/i, "")
          .trim();
      }
    }
    for (const s of stops) {
      if (s.kind === "intro") {
        s.title = "Getting started";
      } else if (s.kind === "lesson") {
        s.title =
          s.n === 0
            ? "Getting started"
            : `${chapter} ${s.n}${s.header ? `: ${s.header}` : ""}`;
      }
    }
    // Scenarios and intros join the group of the numbered lesson after them.
    let pending: RawStop[] = [];
    for (const s of stops) {
      if (s.kind !== "lesson") {
        pending.push(s);
        continue;
      }
      const last = groups[groups.length - 1];
      if (last && last.n === s.n) {
        last.stops.push(...pending, s);
      } else {
        groups.push({
          n: s.n ?? null,
          week: null,
          label: s.n === 0 ? "Start" : `${chapter} ${s.n}`,
          stops: [...pending, s],
        });
      }
      pending = [];
    }
    if (pending.length) {
      if (groups.length) {
        groups[groups.length - 1].stops.push(...pending);
      } else {
        groups.push({ n: null, week: null, label: "Start", stops: pending });
      }
    }
  }

  return { stops: groups.flatMap((g) => g.stops), groups };
}

// Exact `courseModel` from original Sprout `packages/client-runtime/src/course-model.ts`.
export function buildCourseModel(course: CatalogCourse, doneIds: ReadonlySet<string>): RoadmapCourseModel {
  const { groups } = structureCourse(course);
  const order = groups.flatMap((group) => group.stops.flatMap((stop) => stop.lessons));
  const done = new Map<string, boolean>(order.map((lesson) => [lesson.id, doneIds.has(lesson.id)]));
  const open = (lesson: CatalogLesson) => isAvailable(lesson) && !done.get(lesson.id);
  const next = order.find(open) ?? null;
  const available = order.filter(isAvailable);
  const lessonsDone = available.filter((lesson) => done.get(lesson.id)).length;

  let index = 0;
  const decoratedGroups: RoadmapGroup[] = groups.map((group) => ({
    label: group.label,
    week: group.week,
    n: group.n,
    stops: group.stops.map((stop) => {
      const saved = stop.lessons.filter(isAvailable);
      const complete = saved.filter((lesson) => done.get(lesson.id)).length;
      const state: StopState = !saved.length
        ? "unavailable"
        : complete === saved.length
          ? "done"
          : next && saved.includes(next)
            ? "current"
            : complete
              ? "started"
              : "todo";
      return {
        ...stop,
        groupLabel: group.label,
        index: index++,
        total: saved.length,
        done: complete,
        state,
      };
    }),
  }));

  const stops = decoratedGroups.flatMap((group) => group.stops);
  const reachable = stops.filter((stop) => stop.state !== "unavailable");
  const stopsDone = reachable.filter((stop) => stop.state === "done").length;
  const stopsTotal = reachable.length;
  const videoCount = order.reduce((sum, l) => sum + l.videos.length, 0);

  return {
    course,
    groups: decoratedGroups,
    stops,
    done,
    next,
    lessonsDone,
    lessonsTotal: available.length,
    percent: available.length ? Math.floor((lessonsDone / available.length) * 100) : 0,
    stopsDone,
    stopsTotal,
    stopPercent: stopsTotal ? Math.floor((stopsDone / stopsTotal) * 100) : 0,
    videoCount,
  };
}

// Exact `lessonKind` from original Sprout `packages/client-runtime/src/courses.ts`.
export function lessonKind(lesson: CatalogLesson): { kind: LessonKind; label: string; icon: KindIcon } {
  const title = lesson.title;
  if (isListening(lesson)) {
    return { kind: "listening", label: "Intensive listening", icon: "headphones" };
  }
  if (/vocabulary list/i.test(title)) return { kind: "vocab", label: "Vocabulary", icon: "list" };
  if (/quiz/i.test(title)) return { kind: "quiz", label: "Quiz", icon: "quiz" };
  if (/vocal (messaging )?hacks?/i.test(title)) {
    return { kind: "vocal", label: "Vocal hack", icon: "mic" };
  }
  if (/challenge|diary|checkpoint/i.test(title)) {
    return { kind: "task", label: "Task", icon: "task" };
  }
  if (BREAKDOWN.test(title)) return { kind: "breakdown", label: "Breakdown", icon: "video" };
  if (lesson.videos.length) return { kind: "video", label: "Video", icon: "video" };
  return { kind: "page", label: "Page", icon: "page" };
}

export function lessonMinutes(lesson: CatalogLesson): number | null {
  const seconds = lesson.videos.reduce((total, video) => total + (video.seconds || 0), 0);
  return seconds ? Math.max(1, Math.round(seconds / 60)) : null;
}

// Exact `roadLayout` from original Sprout `packages/client-runtime/src/courses.ts`.
export function roadLayout(model: RoadmapCourseModel, width: number): RoadLayoutResult {
  const packed = !model.groups.some(
    (group) => (group.week !== undefined && group.week !== null) || group.label === "Bonus",
  );
  const per = packed ? (width >= 1000 ? 3 : width >= 640 ? 2 : 1) : 1;
  const cell = width / per;
  const cols = packed ? (cell >= 420 ? 4 : 3) : width >= 820 ? 5 : width >= 560 ? 4 : 3;
  return { packed, per, cols };
}

// Exact `roadRows` from original Sprout `packages/client-runtime/src/courses.ts`.
export function roadRows(stops: readonly RoadmapStop[], cols: number, packed: boolean): RoadRowsResult {
  const safeCols = Math.max(1, cols);
  const height = packed ? 150 : safeCols >= 5 ? 170 : 150;
  const dip = 34;
  const rowCount = Math.ceil(stops.length / safeCols);
  const points: RoadPoint[] = stops.map((stop, i) => {
    const row = Math.floor(i / safeCols);
    const column = row % 2 ? safeCols - 1 - (i % safeCols) : i % safeCols;
    return {
      stop,
      row,
      column,
      dip: column % 2 === 1,
      x: ((column + 0.5) / safeCols) * 1000,
      y: row * height + 40 + (column % 2 ? dip : 0),
    };
  });

  const lines: RoadLine[] = points.slice(1).map((to, i) => {
    const from = points[i]!;
    const middle = (from.x + to.x) / 2;
    return {
      key: `${from.stop.index}-${to.stop.index}`,
      d:
        Math.abs(from.y - to.y) > height / 2
          ? `M${from.x} ${from.y}L${to.x} ${to.y}`
          : `M${from.x} ${from.y}C${middle} ${from.y} ${middle} ${to.y} ${to.x} ${to.y}`,
      done:
        from.stop.state === "done" &&
        (to.stop.state === "done" || to.stop.state === "current" || to.stop.state === "started"),
    };
  });

  return {
    tall: height === 170,
    viewHeight: rowCount * height + 20,
    rows: Array.from({ length: rowCount }, (_, row) => ({
      reverse: row % 2 === 1,
      cells: points.filter((point) => point.row === row),
    })),
    lines,
  };
}
