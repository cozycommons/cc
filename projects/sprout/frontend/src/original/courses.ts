import type { CatalogCourse, CatalogLesson } from "../roadmapModel";
import { nextRoot, shortCourse } from "./links";

export { shortCourse };

export type Lesson = CatalogLesson & { available: boolean };
export type Course = Omit<CatalogCourse, "lessons"> & { lessons: Lesson[] };

export interface StopStructure {
  title: string;
  lessons: Lesson[];
}
export interface GroupStructure {
  label: string;
  week?: number | null;
  stops: StopStructure[];
}
export type StopState = "unavailable" | "done" | "current" | "started" | "todo";
export interface Stop extends StopStructure {
  index: number;
  groupLabel: string;
  done: number;
  total: number;
  state: StopState;
}
export interface Group {
  label: string;
  week?: number | null;
  stops: Stop[];
}
export interface CourseModel {
  course: Course;
  stops: Stop[];
  groups: Group[];
  next: Lesson | undefined;
  recentAt: string;
  done: ReadonlyMap<string, boolean>;
  lessonsDone: number;
  lessonsTotal: number;
  percent: number;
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
type KindIcon = "headphones" | "list" | "quiz" | "mic" | "task" | "video" | "page";

const SETUP_MODULE = /\b(mindset|tools)\b/i;
const STUDY_ADVICE =
  /\bcongrats\b|\bnext step\b|^intro to the\b|\bhow to practice\b|\bto practice listening\b|\bwhen practicing\b|\bpractice tactics\b|\bmemoriz|\bimprove your\b/i;
const WRITTEN_CHINESE = /\p{Script=Han}/gu;
const MIN_WRITTEN_CHINESE = 8;
const SCENE = /\s*\((Breakdown|Listening|Vocal Hacks?)\)\s*$/i;
const BREAKDOWN = /\(Breakdown\)/i;

export function isListening(lesson: Lesson) {
  return /^Intensive Listening\b/i.test(lesson?.title || "");
}

export function teachesLanguage({ title, sourceModule = "", videos, pdfs = [], notes = [], drill }: CatalogLesson) {
  if (drill) return true;
  if (SETUP_MODULE.test(sourceModule) || STUDY_ADVICE.test(title)) return false;
  if (videos.length > 0 || pdfs.length > 0) return true;
  return (notes.join("").match(WRITTEN_CHINESE)?.length ?? 0) >= MIN_WRITTEN_CHINESE;
}

export function lessonNumber(title: string) {
  if (/checkpoint/i.test(title)) return null;
  const lead = title.match(/^(\d+)\.(\d+)?\s/);
  if (lead) return Number(lead[1]);
  const tail = title.match(/(\d+)(?:\s+Vocabulary List)?\s*$/i);
  return tail ? Number(tail[1]) : null;
}

type RunStop = StopStructure & {
  kind?: "scene" | "lesson" | "intro";
  base?: string;
  n?: number;
  header?: string;
  week?: number | null;
};
type RunGroup = GroupStructure & { n?: number | null; stops: RunStop[] };

export function structure(course: Course): { stops: RunStop[]; groups: RunGroup[] } {
  const lessons = [...course.lessons].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const stops: RunStop[] = [];
  const groups: RunGroup[] = [];
  if (lessons.some((l) => l.sourceModule)) {
    for (const l of lessons) {
      const last = stops.at(-1);
      if (last && last.title === (l.sourceModule || "Other")) last.lessons.push(l);
      else stops.push({ title: l.sourceModule || "Other", week: l.week, lessons: [l] });
    }
    for (const s of stops) {
      const label =
        s.week === 0 ? "Day 1–3" : Number.isInteger(s.week) ? "Week " + s.week : "Bonus";
      const last = groups.at(-1);
      if (last?.label === label) last.stops.push(s);
      else groups.push({ label, week: Number.isInteger(s.week) ? s.week : null, stops: [s] });
    }
  } else {
    const chapter = /kickstarter/i.test(course.title) ? "Chapter" : "Lesson";
    let cur: RunStop | null = null;
    for (const l of lessons) {
      if (SCENE.test(l.title)) {
        const base = l.title.replace(SCENE, "").trim();
        if (!(cur?.kind === "scene" && cur.base === base))
          stops.push((cur = { kind: "scene", base, title: base, lessons: [] }));
        cur.lessons.push(l);
        continue;
      }
      const n = lessonNumber(l.title);
      if (n !== null && !(cur?.kind === "lesson" && cur.n === n))
        stops.push((cur = { kind: "lesson", n, title: "", lessons: [] }));
      else if (!cur) stops.push((cur = { kind: "intro", title: "", lessons: [] }));
      cur.lessons.push(l);
      if (cur.kind === "lesson" && !cur.header && /^\d+\.(\d+)?\s/.test(l.title))
        cur.header = l.title
          .replace(/^\d+\.(\d+)?\s+/, "")
          .replace(/\s*\((Part \d+|Practice)\)\s*$/i, "")
          .trim();
    }
    for (const s of stops) {
      if (s.kind === "intro") s.title = "Getting started";
      else if (s.kind === "lesson")
        s.title = s.n === 0 ? "Getting started" : chapter + " " + s.n + (s.header ? ": " + s.header : "");
    }
    let pending: RunStop[] = [];
    for (const s of stops) {
      if (s.kind !== "lesson") {
        pending.push(s);
        continue;
      }
      const last = groups.at(-1);
      if (last && last.n === s.n) last.stops.push(...pending, s);
      else
        groups.push({
          n: s.n,
          label: s.n === 0 ? "Start" : chapter + " " + s.n,
          stops: [...pending, s],
        });
      pending = [];
    }
    if (pending.length) {
      if (groups.length) groups.at(-1)!.stops.push(...pending);
      else groups.push({ n: null, label: "Start", stops: pending });
    }
  }
  return { stops: groups.flatMap((g) => g.stops), groups };
}

export function asCourse(course: CatalogCourse): Course {
  return {
    ...course,
    lessons: course.lessons.map((lesson) => ({ ...lesson, available: lesson.available !== false })),
  };
}

export interface Progress {
  done: ReadonlySet<string>;
  touchedAt: ReadonlyMap<string, string>;
}

export function courseModel(course: Course, progress: Progress): CourseModel {
  const { groups } = structure(course);
  const order = groups.flatMap((group) => group.stops.flatMap((stop) => stop.lessons));
  const done = new Map(order.map((lesson) => [lesson.id, progress.done.has(lesson.id)]));
  const open = (lesson: Lesson) => lesson.available && !done.get(lesson.id);
  let recent: Lesson | undefined;
  let recentAt = "";
  for (const lesson of order) {
    const last = progress.touchedAt.get(lesson.id) ?? "";
    if (last > recentAt) {
      recent = lesson;
      recentAt = last;
    }
  }
  const next =
    recent && open(recent)
      ? recent
      : (order.slice(recent ? order.indexOf(recent) + 1 : 0).find(open) ?? order.find(open));
  const available = order.filter((lesson) => lesson.available);
  const lessonsDone = available.filter((lesson) => done.get(lesson.id)).length;
  let index = 0;
  const decorated = groups.map((group) => ({
    label: group.label,
    week: group.week,
    stops: group.stops.map((stop) => {
      const saved = stop.lessons.filter((lesson) => lesson.available);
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
        title: stop.title,
        lessons: stop.lessons,
        groupLabel: group.label,
        index: index++,
        total: saved.length,
        done: complete,
        state,
      };
    }),
  }));
  return {
    course,
    groups: decorated,
    stops: decorated.flatMap((group) => group.stops),
    done,
    next,
    recentAt,
    lessonsDone,
    lessonsTotal: available.length,
    percent: available.length ? Math.floor((lessonsDone / available.length) * 100) : 0,
  };
}

export function lessonKind(lesson: Lesson): { kind: LessonKind; label: string; icon: KindIcon } {
  const title = lesson.title;
  if (isListening(lesson))
    return { kind: "listening", label: "Intensive listening", icon: "headphones" };
  if (/vocabulary list/i.test(title)) return { kind: "vocab", label: "Vocabulary", icon: "list" };
  if (/quiz/i.test(title)) return { kind: "quiz", label: "Quiz", icon: "quiz" };
  if (/vocal (messaging )?hacks?/i.test(title))
    return { kind: "vocal", label: "Vocal hack", icon: "mic" };
  if (/challenge|diary|checkpoint/i.test(title))
    return { kind: "task", label: "Challenge", icon: "task" };
  if (BREAKDOWN.test(title)) return { kind: "breakdown", label: "Breakdown", icon: "video" };
  if (lesson.videos.length) return { kind: "video", label: "Video", icon: "video" };
  return { kind: "page", label: "Page", icon: "page" };
}

export function lessonPage(lesson: Lesson) {
  return nextRoot + "/lesson/" + lesson.id;
}
export function nextLessonInCourse(model: CourseModel, current: Lesson): Lesson | undefined {
  const ordered = model.stops.flatMap((stop) => stop.lessons).filter((lesson) => lesson.available);
  const index = ordered.findIndex((lesson) => lesson.id === current.id);
  return index >= 0 ? ordered[index + 1] : undefined;
}
export function roadmapPage(courseId: string, stop?: number) {
  return nextRoot + "/roadmap/" + courseId + (stop === undefined ? "" : "/" + stop);
}
export function minutes(lesson: Lesson) {
  const seconds = lesson.videos.reduce((total, video) => total + video.seconds, 0);
  return seconds ? Math.max(1, Math.round(seconds / 60)) : null;
}

export const count = (total: number, noun: string) => `${total} ${noun}${total === 1 ? "" : "s"}`;

export function stopPercent(model: CourseModel) {
  const reachable = model.stops.filter((stop) => stop.state !== "unavailable");
  const done = reachable.filter((stop) => stop.state === "done").length;
  return {
    done,
    total: reachable.length,
    percent: reachable.length ? Math.floor((done / reachable.length) * 100) : 0,
  };
}

export function roadLayout(model: CourseModel, width: number) {
  const packed = !model.groups.some(
    (group) => (group.week !== undefined && group.week !== null) || group.label === "Bonus",
  );
  const per = packed ? (width >= 1000 ? 3 : width >= 640 ? 2 : 1) : 1;
  const cell = width / per;
  const cols = packed ? (cell >= 420 ? 4 : 3) : width >= 820 ? 5 : width >= 560 ? 4 : 3;
  return { packed, per, cols };
}

export function roadRows(stops: readonly Stop[], cols: number, packed: boolean) {
  const height = packed ? 150 : cols >= 5 ? 170 : 150;
  const dip = 34;
  const rows = Math.ceil(stops.length / cols);
  const points = stops.map((stop, i) => {
    const row = Math.floor(i / cols);
    const column = row % 2 ? cols - 1 - (i % cols) : i % cols;
    return {
      stop,
      row,
      column,
      dip: column % 2 === 1,
      x: ((column + 0.5) / cols) * 1000,
      y: row * height + 40 + (column % 2 ? dip : 0),
    };
  });
  const lines = points.slice(1).map((to, i) => {
    const from = points[i]!;
    const middle = (from.x + to.x) / 2;
    return {
      key: from.stop.index + "-" + to.stop.index,
      d:
        Math.abs(from.y - to.y) > height / 2
          ? `M${from.x} ${from.y}L${to.x} ${to.y}`
          : `M${from.x} ${from.y}C${middle} ${from.y} ${middle} ${to.y} ${to.x} ${to.y}`,
      done: from.stop.state === "done" && ["done", "current", "started"].includes(to.stop.state),
    };
  });
  return {
    tall: height === 170,
    viewHeight: rows * height + 20,
    rows: Array.from({ length: rows }, (_, row) => ({
      reverse: row % 2 === 1,
      cells: points.filter((point) => point.row === row),
    })),
    lines,
  };
}
