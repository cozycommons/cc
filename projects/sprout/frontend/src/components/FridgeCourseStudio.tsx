import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ExternalLink,
  FileText,
  Film,
  Headphones,
  HelpCircle,
  List,
  Map as MapIcon,
  Mic,
  Play,
  Snowflake,
  Trophy,
  X,
} from "lucide-react";
import { fridgeApi, type FridgeLibraryItem, type FridgeMember, type FridgeTicket } from "../api";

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

interface CourseStop {
  title: string;
  week?: number | null;
  kind?: "scene" | "lesson" | "intro";
  base?: string;
  n?: number;
  header?: string;
  lessons: CatalogLesson[];
}

interface CourseGroup {
  label: string;
  week?: number | null;
  n?: number | null;
  stops: CourseStop[];
}

interface CourseModel {
  course: CatalogCourse;
  stops: CourseStop[];
  groups: CourseGroup[];
  lessonsTotal: number;
  lessonsDone: number;
  stopsTotal: number;
  stopsDone: number;
  percent: number;
  stopPercent: number;
  videoCount: number;
  next: CatalogLesson | null;
}

const SCENE_RE = /\s*(?:[-–—:]\s*)?(?:scene|scenario|dialogue)\b.*$/i;
const READY_STATES = new Set(["filling", "hot"]);
const POLL_MS = 3500;
const MAX_POLLS = 36;
const WARM_THUMB_BATCH = 60;

function shortCourseTitle(title: string): string {
  return title
    .replace(/^The\s+/i, "")
    .replace(/^Canto to Mando Blueprint\s*[-–—]\s*/i, "Blueprint · ")
    .replace(/^Confident Cantonese\s+/i, "Cantonese · ");
}

function lessonNumber(title: string): number | null {
  if (/checkpoint/i.test(title)) return null;
  const lead = title.match(/^(\d+)\.(\d+)?\s/);
  if (lead) return Number(lead[1]);
  const tail = title.match(/(\d+)(?:\s+Vocabulary List)?\s*$/i);
  return tail ? Number(tail[1]) : null;
}

function structureCourse(course: CatalogCourse): { stops: CourseStop[]; groups: CourseGroup[] } {
  const lessons = [...course.lessons].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const stops: CourseStop[] = [];
  const groups: CourseGroup[] = [];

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
    let cur: CourseStop | null = null;
    for (const l of lessons) {
      if (SCENE_RE.test(l.title)) {
        const base = l.title.replace(SCENE_RE, "").trim() || l.title;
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
      if (s.kind === "intro") s.title = "Getting started";
      else if (s.kind === "lesson") {
        s.title =
          s.n === 0
            ? "Getting started"
            : `${chapter} ${s.n}${s.header ? `: ${s.header}` : ""}`;
      }
    }
    let pending: CourseStop[] = [];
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
          label: s.n === 0 ? "Start" : `${chapter} ${s.n}`,
          stops: [...pending, s],
        });
      }
      pending = [];
    }
    if (pending.length) {
      if (groups.length) groups[groups.length - 1].stops.push(...pending);
      else groups.push({ n: null, label: "Start", stops: pending });
    }
  }
  return { stops: groups.flatMap((g) => g.stops), groups };
}

function buildCourseModel(course: CatalogCourse, doneIds: Set<string>): CourseModel {
  const { stops, groups } = structureCourse(course);
  const lessonsTotal = course.lessons.length;
  const lessonsDone = course.lessons.filter((l) => doneIds.has(l.id)).length;
  const stopsTotal = stops.length;
  const stopsDone = stops.filter(
    (s) => s.lessons.length > 0 && s.lessons.every((l) => doneIds.has(l.id)),
  ).length;
  const next = course.lessons.find((l) => !doneIds.has(l.id)) ?? null;
  const videoCount = course.lessons.reduce((sum, l) => sum + l.videos.length, 0);
  return {
    course,
    stops,
    groups,
    lessonsTotal,
    lessonsDone,
    stopsTotal,
    stopsDone,
    percent: lessonsTotal ? Math.round((lessonsDone / lessonsTotal) * 100) : 0,
    stopPercent: stopsTotal ? Math.round((stopsDone / stopsTotal) * 100) : 0,
    videoCount,
    next,
  };
}

function lessonKind(lesson: CatalogLesson): { kind: string; label: string } {
  const t = lesson.title;
  if (/listening|shadowing/i.test(t)) return { kind: "listening", label: "Intensive listening" };
  if (/vocabulary list/i.test(t)) return { kind: "vocab", label: "Vocabulary" };
  if (/quiz|checkpoint/i.test(t)) return { kind: "quiz", label: "Quiz" };
  if (/vocal (messaging )?hacks?/i.test(t)) return { kind: "vocal", label: "Vocal hack" };
  return { kind: "video", label: lesson.videos.length > 0 ? "Video lesson" : "Lesson" };
}

function lessonMinutes(lesson: CatalogLesson): number | null {
  const sec = lesson.videos.reduce((sum, v) => sum + (v.seconds || 0), 0);
  return sec > 0 ? Math.max(1, Math.round(sec / 60)) : null;
}

function safeMemberUrl(baseUrl: string, memberPath: string): string | null {
  if (!baseUrl || !memberPath || memberPath.startsWith("/") || memberPath.includes("\\")) return null;
  const parts = memberPath.split("/");
  if (parts.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return baseUrl + parts.map((segment) => encodeURIComponent(segment)).join("/");
}

function stateLabel(member: FridgeMember | undefined): string {
  if (!member) return "In Fridge";
  if (member.state === "hot") return "Hot";
  if (member.state === "queued") return "Queued";
  if (member.state === "filling") {
    if (member.size > 0 && member.bytes_ready && member.bytes_ready > 0) {
      const pct = Math.min(99, Math.floor((member.bytes_ready / member.size) * 100));
      return `Thawing (${pct}%)`;
    }
    return "Thawing";
  }
  return "Cold";
}

function loadDoneSet(userId: string | null): Set<string> {
  try {
    const key = `sprout:${userId ?? "local"}:fridge-done`;
    const raw = window.localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveDoneSet(userId: string | null, set: Set<string>): void {
  try {
    const key = `sprout:${userId ?? "local"}:fridge-done`;
    window.localStorage.setItem(key, JSON.stringify([...set]));
  } catch {
    // Ignore storage quota errors.
  }
}

interface FridgeCourseStudioProps {
  fridgeItems: FridgeLibraryItem[];
  userId: string | null;
  completedLessons?: string[];
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  initialMode?: "courses" | "roadmap";
}

export function FridgeCourseStudio({
  fridgeItems,
  userId,
  completedLessons,
  onToggleLessonDone,
  initialMode = "courses",
}: FridgeCourseStudioProps) {
  const catalogLib = useMemo(
    () => fridgeItems.find((item) => item.label === "sprout-catalog") ?? null,
    [fridgeItems],
  );
  const libsByLabel = useMemo(
    () => new Map(fridgeItems.map((item) => [item.label, item])),
    [fridgeItems],
  );

  const [catalog, setCatalog] = useState<SproutFridgeCatalog | null>(null);
  const [catalogBaseUrl, setCatalogBaseUrl] = useState<string>("");
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "thawing" | "ready" | "error">("idle");
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [doneIds, setDoneIds] = useState<Set<string>>(() =>
    completedLessons !== undefined ? new Set(completedLessons) : loadDoneSet(userId),
  );

  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(null);
  const [selectedStopIndex, setSelectedStopIndex] = useState<number | null>(null);
  const [activeLessonId, setActiveLessonId] = useState<string | null>(null);
  const [playerPhase, setPlayerPhase] = useState<"idle" | "opening" | "thawing" | "playing" | "failed">("idle");
  const [playerSrc, setPlayerSrc] = useState<string>("");
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [playerMember, setPlayerMember] = useState<FridgeMember | undefined>(undefined);
  const [playerAttempt, setPlayerAttempt] = useState(0);

  const [activePdf, setActivePdf] = useState<CatalogPdf | null>(null);
  const [pdfPhase, setPdfPhase] = useState<"idle" | "opening" | "thawing" | "ready" | "failed">("idle");
  const [pdfSrc, setPdfSrc] = useState<string>("");
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfMember, setPdfMember] = useState<FridgeMember | undefined>(undefined);
  const [pdfAttempt, setPdfAttempt] = useState(0);

  const ticketsRef = useRef<Map<string, FridgeTicket>>(new Map());
  const warmedThumbsRef = useRef<Set<string>>(new Set());
  const pollsRef = useRef(0);
  const pdfPollsRef = useRef(0);

  useEffect(() => {
    setDoneIds(completedLessons !== undefined ? new Set(completedLessons) : loadDoneSet(userId));
  }, [userId, completedLessons]);

  const getTicket = useCallback(async (libraryId: string): Promise<string> => {
    const held = ticketsRef.current.get(libraryId);
    if (held && Date.parse(held.expires_at) - Date.now() > 60_000) {
      return held.base_url;
    }
    const issued = await fridgeApi.ticket(libraryId);
    ticketsRef.current.set(libraryId, issued);
    return issued.base_url;
  }, []);

  // Fetch catalog.json from sprout-catalog in Fridge (thawing on demand if cold).
  useEffect(() => {
    if (!catalogLib) {
      setCatalog(null);
      setCatalogStatus("idle");
      return;
    }
    let cancelled = false;
    (async () => {
      setCatalogStatus("loading");
      setCatalogError(null);
      try {
        const baseUrl = await getTicket(catalogLib.library_id);
        if (cancelled) return;
        setCatalogBaseUrl(baseUrl);
        const catUrl = safeMemberUrl(baseUrl, "catalog.json");
        if (!catUrl) throw new Error("Invalid catalog path");

        for (let attempt = 0; attempt < 15; attempt++) {
          if (cancelled) return;
          const resp = await fetch(catUrl, { mode: "cors", credentials: "omit" });
          if (resp.ok) {
            const parsed = (await resp.json()) as SproutFridgeCatalog;
            if (cancelled) return;
            setCatalog(parsed);
            setCatalogStatus("ready");
            if (initialMode === "roadmap" && parsed.courses.length > 0) {
              setSelectedCourseId((prev) => prev ?? parsed.courses[0].id);
            }
            return;
          }
          if (resp.status === 503) {
            setCatalogStatus("thawing");
            await new Promise((resolve) => setTimeout(resolve, 2500));
            continue;
          }
          throw new Error(`Could not load Sprout catalog (${resp.status})`);
        }
        throw new Error("Timed out thawing Sprout catalog from Fridge.");
      } catch (err) {
        if (!cancelled) {
          setCatalogStatus("error");
          setCatalogError(err instanceof Error ? err.message : "Could not load Sprout catalog");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [catalogLib, getTicket, initialMode]);

  const models = useMemo(
    () => (catalog ? catalog.courses.map((c) => buildCourseModel(c, doneIds)) : []),
    [catalog, doneIds],
  );

  const activeModel = useMemo(
    () => (selectedCourseId ? models.find((m) => m.course.id === selectedCourseId) ?? null : null),
    [models, selectedCourseId],
  );

  const activeStop = useMemo(
    () =>
      activeModel && selectedStopIndex !== null
        ? activeModel.stops[selectedStopIndex] ?? null
        : null,
    [activeModel, selectedStopIndex],
  );

  const activeLesson = useMemo(
    () => (activeStop && activeLessonId ? activeStop.lessons.find((l) => l.id === activeLessonId) ?? null : null),
    [activeStop, activeLessonId],
  );

  // Warm thumbnails in the background for visible module stop (or first preview thumbs on course library).
  useEffect(() => {
    if (!catalogLib || catalogStatus !== "ready") return;
    const wanted: string[] = [];
    if (activeStop) {
      for (const l of activeStop.lessons) {
        const tp = l.videos[0]?.thumbPath;
        if (tp && !warmedThumbsRef.current.has(tp)) wanted.push(tp);
      }
    } else if (catalog) {
      for (const c of catalog.courses) {
        const firstThumb = c.lessons.find((l) => l.videos[0]?.thumbPath)?.videos[0]?.thumbPath;
        if (firstThumb && !warmedThumbsRef.current.has(firstThumb)) wanted.push(firstThumb);
      }
    }
    if (wanted.length === 0) return;
    const batch = wanted.slice(0, WARM_THUMB_BATCH);
    for (const p of batch) warmedThumbsRef.current.add(p);
    void fridgeApi.warm(catalogLib.library_id, batch).catch(() => {
      for (const p of batch) warmedThumbsRef.current.delete(p);
    });
  }, [catalogLib, catalogStatus, activeStop, catalog]);

  const toggleDone = useCallback(
    (lessonId: string, courseId?: string) => {
      const nextCompleted = !doneIds.has(lessonId);
      const next = new Set(doneIds);
      if (nextCompleted) next.add(lessonId);
      else next.delete(lessonId);
      saveDoneSet(userId, next);
      setDoneIds(next);
      const targetCourseId = courseId ?? selectedCourseId ?? "sprout";
      if (onToggleLessonDone) {
        void Promise.resolve(onToggleLessonDone(lessonId, targetCourseId, nextCompleted)).catch(() => {
          // Local storage retains the toggle if the DO sync fails transiently.
        });
      }
    },
    [doneIds, userId, selectedCourseId, onToggleLessonDone],
  );

  const fetchMemberState = useCallback(async (libraryId: string, targetPath: string): Promise<FridgeMember | undefined> => {
    let cursor: string | undefined;
    for (let pageIdx = 0; pageIdx < 6; pageIdx++) {
      const page = await fridgeApi.members(libraryId, cursor);
      const found = page.members.find((m) => m.path === targetPath);
      if (found) return found;
      if (!page.next) break;
      cursor = page.next;
    }
    return undefined;
  }, []);

  const openLessonVideo = useCallback(
    (lesson: CatalogLesson) => {
      pollsRef.current = 0;
      setPlayerAttempt(0);
      setPlayerError(null);
      setPlayerSrc("");
      setPlayerMember(undefined);
      setActiveLessonId(lesson.id);
      setPlayerPhase("opening");
    },
    [],
  );

  const openLessonPdf = useCallback((pdf: CatalogPdf) => {
    pdfPollsRef.current = 0;
    setPdfAttempt(0);
    setPdfError(null);
    setPdfSrc("");
    setPdfMember(undefined);
    setActivePdf(pdf);
    setPdfPhase("opening");
  }, []);

  const closeLessonPdf = useCallback(() => {
    setActivePdf(null);
    setPdfPhase("idle");
    setPdfSrc("");
    setPdfError(null);
    setPdfMember(undefined);
  }, []);

  useEffect(() => {
    if (playerPhase !== "opening" || !activeModel || !activeLesson) return;
    const video = activeLesson.videos[0];
    if (!video || !video.fridgePath) {
      setPlayerPhase("failed");
      setPlayerError("This lesson does not have a frozen video in Fridge yet.");
      return;
    }
    const courseLib = libsByLabel.get(activeModel.course.fridgeLabel);
    if (!courseLib) {
      setPlayerPhase("failed");
      setPlayerError(
        `Video pack "${activeModel.course.fridgeLabel}" is still freezing into Fridge. Check back in a moment.`,
      );
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const [baseUrl, member] = await Promise.all([
          getTicket(courseLib.library_id),
          fetchMemberState(courseLib.library_id, video.fridgePath),
        ]);
        if (cancelled) return;
        const url = safeMemberUrl(baseUrl, video.fridgePath);
        if (!url) throw new Error("Invalid video path");
        setPlayerSrc(url);
        setPlayerMember(member);
        if (!member || member.state === "cold") {
          await fridgeApi.warm(courseLib.library_id, [video.fridgePath]);
          if (cancelled) return;
          const refreshed = await fetchMemberState(courseLib.library_id, video.fridgePath);
          if (!cancelled) setPlayerMember(refreshed);
          if (!cancelled) setPlayerPhase(refreshed && READY_STATES.has(refreshed.state) ? "playing" : "thawing");
        } else {
          setPlayerPhase(READY_STATES.has(member.state) ? "playing" : "thawing");
        }
      } catch (err) {
        if (!cancelled) {
          setPlayerPhase("failed");
          setPlayerError(err instanceof Error ? err.message : "Could not open lesson video");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [playerPhase, activeModel, activeLesson, libsByLabel, getTicket, fetchMemberState]);

  useEffect(() => {
    if (playerPhase !== "thawing" || !activeModel || !activeLesson) return;
    const video = activeLesson.videos[0];
    const courseLib = libsByLabel.get(activeModel.course.fridgeLabel);
    if (!video?.fridgePath || !courseLib) return;

    const timer = setTimeout(async () => {
      pollsRef.current += 1;
      if (pollsRef.current > MAX_POLLS) {
        setPlayerPhase("failed");
        setPlayerError("Thaw timed out. Make sure one of your machines running fridge serve is online.");
        return;
      }
      try {
        const refreshed = await fetchMemberState(courseLib.library_id, video.fridgePath);
        setPlayerMember(refreshed);
        if (refreshed && READY_STATES.has(refreshed.state)) {
          setPlayerPhase("playing");
          return;
        }
      } catch {
        // Retry on next poll tick.
      }
      setPlayerAttempt((n) => n + 1);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [playerPhase, playerAttempt, activeModel, activeLesson, libsByLabel, fetchMemberState]);

  useEffect(() => {
    if (pdfPhase !== "opening" || !activeModel || !activePdf) return;
    const pdfLabel = activeModel.course.pdfLabel || "sprout-pdfs";
    const pdfLib = libsByLabel.get(pdfLabel);
    if (!pdfLib) {
      setPdfPhase("failed");
      setPdfError(`PDF pack "${pdfLabel}" is not published in Fridge yet.`);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const [baseUrl, member] = await Promise.all([
          getTicket(pdfLib.library_id),
          fetchMemberState(pdfLib.library_id, activePdf.fridgePath),
        ]);
        if (cancelled) return;
        const url = safeMemberUrl(baseUrl, activePdf.fridgePath);
        if (!url) throw new Error("Invalid PDF path");
        setPdfSrc(url);
        setPdfMember(member);
        if (!member || member.state === "cold") {
          await fridgeApi.warm(pdfLib.library_id, [activePdf.fridgePath]);
          if (cancelled) return;
          const refreshed = await fetchMemberState(pdfLib.library_id, activePdf.fridgePath);
          if (!cancelled) setPdfMember(refreshed);
          if (!cancelled) setPdfPhase(refreshed && READY_STATES.has(refreshed.state) ? "ready" : "thawing");
        } else {
          setPdfPhase(READY_STATES.has(member.state) ? "ready" : "thawing");
        }
      } catch (err) {
        if (!cancelled) {
          setPdfPhase("failed");
          setPdfError(err instanceof Error ? err.message : "Could not open lesson PDF");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfPhase, activeModel, activePdf, libsByLabel, getTicket, fetchMemberState]);

  useEffect(() => {
    if (pdfPhase !== "thawing" || !activeModel || !activePdf) return;
    const pdfLabel = activeModel.course.pdfLabel || "sprout-pdfs";
    const pdfLib = libsByLabel.get(pdfLabel);
    if (!pdfLib) return;

    const timer = setTimeout(async () => {
      pdfPollsRef.current += 1;
      if (pdfPollsRef.current > MAX_POLLS) {
        setPdfPhase("failed");
        setPdfError("PDF thaw timed out. Make sure one of your machines running fridge serve is online.");
        return;
      }
      try {
        const refreshed = await fetchMemberState(pdfLib.library_id, activePdf.fridgePath);
        setPdfMember(refreshed);
        if (refreshed && READY_STATES.has(refreshed.state)) {
          setPdfPhase("ready");
          return;
        }
      } catch {
        // Retry on next poll tick.
      }
      setPdfAttempt((n) => n + 1);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [pdfPhase, pdfAttempt, activeModel, activePdf, libsByLabel, fetchMemberState]);

  if (!catalogLib) return null;

  if (catalogStatus === "loading" || catalogStatus === "thawing") {
    return (
      <section className="sp-card sp-stack" aria-label="Loading Sprout courses">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">COURSES · COZY FRIDGE</p>
            <h2>Loading your course library…</h2>
          </div>
          <span className="sp-pill sp-pill--ok">
            <Snowflake size={13} aria-hidden="true" />
            {catalogStatus === "thawing" ? "Thawing catalog" : "Connecting"}
          </span>
        </div>
        <p className="sp-muted" role="status" style={{ margin: 0 }}>
          {catalogStatus === "thawing"
            ? "Thawing your encrypted Sprout catalog and thumbnails from Google Drive into the VPS hot cache…"
            : "Fetching your Sprout courses and roadmaps from Cozy Fridge…"}
        </p>
      </section>
    );
  }

  if (catalogStatus === "error" || !catalog) {
    return (
      <section className="sp-card sp-stack">
        <p className="sp-eyebrow">COURSES · COZY FRIDGE</p>
        <h2>Could not load Sprout catalog</h2>
        <div className="sp-alert" role="alert">
          {catalogError || "Catalog unavailable"}
        </div>
      </section>
    );
  }

  // View 3: Module Stop View with 108px Video Thumbnails + Dark Media Stage
  if (activeModel && activeStop && selectedStopIndex !== null) {
    const groupLabel =
      activeModel.groups.find((g) => g.stops.includes(activeStop))?.label ?? "Course";
    const activeLessonIdx = activeLesson
      ? activeStop.lessons.findIndex((l) => l.id === activeLesson.id)
      : -1;

    return (
      <div className="sp-stack" data-testid="sprout-module-view">
        <div className="sp-row sp-row--between">
          <Button
            className="sp-btn--ghost sp-btn--sm"
            onClick={() => {
              setSelectedStopIndex(null);
              setActiveLessonId(null);
              setPlayerPhase("idle");
              setPlayerSrc("");
              closeLessonPdf();
            }}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            Back to {shortCourseTitle(activeModel.course.title)} roadmap
          </Button>
          <span className="sp-pill">
            Stop {selectedStopIndex + 1} of {activeModel.stopsTotal}
          </span>
        </div>

        <section className="sp-card sp-stack">
          <div className="desk-module-head">
            <span className="desk-pill">{groupLabel.toUpperCase()}</span>
            <h2>{activeStop.title}</h2>
            <p className="sp-muted" style={{ margin: 0 }}>
              {activeStop.lessons.length} {activeStop.lessons.length === 1 ? "lesson" : "lessons"} · videos thaw on demand from Google Drive into the VPS hot cache
            </p>
          </div>

          {activeLesson && (
            <div className="sp-fridge-stage" aria-label="Sprout Fridge video player">
              <div className="sp-row sp-row--between">
                <div>
                  <strong>{activeLesson.title}</strong>
                  <div className="sp-muted" style={{ marginTop: 2 }}>
                    {activeModel.course.title} · {activeStop.title}
                  </div>
                </div>
                <div className="sp-row">
                  <span className={playerMember?.state === "hot" ? "sp-pill sp-pill--ok" : "sp-pill"}>
                    {stateLabel(playerMember)}
                  </span>
                  <Button
                    className="sp-btn--sm"
                    onClick={() => toggleDone(activeLesson.id, activeModel.course.id)}
                  >
                    <Check size={14} aria-hidden="true" />
                    {doneIds.has(activeLesson.id) ? "Completed" : "Mark done"}
                  </Button>
                </div>
              </div>

              {activeLesson.pdfs && activeLesson.pdfs.length > 0 && (
                <div className="sp-row">
                  {activeLesson.pdfs.map((pdf) => (
                    <Button
                      key={pdf.id}
                      className="sp-btn--sm"
                      onClick={() => openLessonPdf(pdf)}
                    >
                      <FileText size={14} aria-hidden="true" />
                      {pdf.title}
                      {pdf.pages ? ` (${pdf.pages}p)` : ""}
                    </Button>
                  ))}
                </div>
              )}

              {playerPhase === "opening" && (
                <p role="status" className="sp-muted" style={{ margin: 0 }}>
                  Requesting playback ticket from Fridge…
                </p>
              )}
              {playerPhase === "thawing" && (
                <p role="status" className="sp-muted" style={{ margin: 0 }}>
                  Thawing from your Google Drive freezer into the VPS hot cache: {stateLabel(playerMember)}. Checking every few seconds…
                </p>
              )}
              {playerPhase === "failed" && playerError && (
                <div className="sp-alert" role="alert">
                  {playerError}
                </div>
              )}
              {playerPhase === "playing" && playerSrc && (
                <video
                  key={`${activeLesson.id}#${playerAttempt}`}
                  className="sp-fridge-video"
                  src={playerSrc}
                  controls
                  crossOrigin="anonymous"
                  preload="metadata"
                  onError={() => setPlayerPhase("thawing")}
                  data-testid="sprout-studio-video"
                />
              )}

              {activeLessonIdx >= 0 && (
                <div className="sp-row sp-row--between">
                  <Button
                    className="sp-btn--sm"
                    disabled={activeLessonIdx === 0}
                    onClick={() => openLessonVideo(activeStop.lessons[activeLessonIdx - 1])}
                  >
                    <ArrowLeft size={14} aria-hidden="true" />
                    Previous lesson
                  </Button>
                  <Button
                    className="sp-btn--sm"
                    disabled={activeLessonIdx >= activeStop.lessons.length - 1}
                    onClick={() => {
                      if (!doneIds.has(activeLesson.id)) toggleDone(activeLesson.id, activeModel.course.id);
                      openLessonVideo(activeStop.lessons[activeLessonIdx + 1]);
                    }}
                  >
                    Next lesson
                    <ArrowRight size={14} aria-hidden="true" />
                  </Button>
                </div>
              )}
            </div>
          )}

          {activePdf && (
            <div className="sp-phrase-row sp-stack" data-testid="sprout-studio-pdf-panel" aria-label="Lesson PDF guide">
              <div className="sp-row sp-row--between">
                <div className="sp-row">
                  <FileText size={16} aria-hidden="true" />
                  <strong>{activePdf.title}</strong>
                  {activePdf.pages ? <span className="sp-pill">{activePdf.pages} pages</span> : null}
                  <span className={pdfMember?.state === "hot" ? "sp-pill sp-pill--ok" : "sp-pill"}>
                    {stateLabel(pdfMember)}
                  </span>
                </div>
                <div className="sp-row">
                  {pdfPhase === "ready" && pdfSrc && (
                    <a
                      className="sp-btn sp-btn--sm"
                      href={pdfSrc}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                      Open PDF
                    </a>
                  )}
                  <Button className="sp-btn--ghost sp-btn--sm" onClick={closeLessonPdf}>
                    <X size={14} aria-hidden="true" />
                    Close
                  </Button>
                </div>
              </div>
              {pdfPhase === "opening" && (
                <p role="status" className="sp-muted" style={{ margin: 0 }}>
                  Opening lesson PDF from Cozy Fridge…
                </p>
              )}
              {pdfPhase === "thawing" && (
                <p role="status" className="sp-muted" style={{ margin: 0 }}>
                  Thawing PDF from Google Drive into the VPS hot cache: {stateLabel(pdfMember)}. Checking every few seconds…
                </p>
              )}
              {pdfPhase === "failed" && pdfError && (
                <div className="sp-alert" role="alert">
                  {pdfError}
                </div>
              )}
              {pdfPhase === "ready" && pdfSrc && (
                <iframe
                  key={`${activePdf.id}#${pdfAttempt}`}
                  className="sp-fridge-pdf"
                  src={pdfSrc}
                  title={activePdf.title}
                  data-testid="sprout-studio-pdf"
                />
              )}
            </div>
          )}

          <ol className="desk-module-list">
            {activeStop.lessons.map((lesson) => {
              const info = lessonKind(lesson);
              const mins = lessonMinutes(lesson);
              const isDone = doneIds.has(lesson.id);
              const isCurrent = activeLessonId === lesson.id;
              const video = lesson.videos[0];
              const thumbUrl = video?.thumbPath && catalogBaseUrl
                ? safeMemberUrl(catalogBaseUrl, video.thumbPath)
                : null;
              const hasVideo = Boolean(video?.fridgePath);
              const packReady = libsByLabel.has(activeModel.course.fridgeLabel);

              return (
                <li
                  key={lesson.id}
                  className={`desk-part desk-part-${info.kind}${isDone ? " is-done" : ""}${isCurrent ? " is-current" : ""}`}
                >
                  <div className="desk-part-card">
                    <button
                      type="button"
                      className="desk-part-dot"
                      aria-label={isDone ? `Mark ${lesson.title} incomplete` : `Mark ${lesson.title} done`}
                      onClick={() => toggleDone(lesson.id, activeModel.course.id)}
                    >
                      {isDone ? (
                        <Check size={16} aria-hidden="true" />
                      ) : info.kind === "listening" ? (
                        <Headphones size={16} aria-hidden="true" />
                      ) : info.kind === "vocab" ? (
                        <List size={16} aria-hidden="true" />
                      ) : info.kind === "quiz" ? (
                        <HelpCircle size={16} aria-hidden="true" />
                      ) : info.kind === "vocal" ? (
                        <Mic size={16} aria-hidden="true" />
                      ) : (
                        <Play size={15} aria-hidden="true" />
                      )}
                    </button>

                    <div className={`desk-part-thumb desk-thumb-${activeModel.course.rank % 4}`}>
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt=""
                          loading="lazy"
                          crossOrigin="anonymous"
                          onError={(e) => {
                            e.currentTarget.style.display = "none";
                          }}
                        />
                      ) : (
                        <Film size={20} aria-hidden="true" />
                      )}
                      {mins !== null && <span className="desk-thumb-dur">{mins}m</span>}
                    </div>

                    <div className="desk-part-main">
                      <div className="desk-part-type">{info.label.toUpperCase()}</div>
                      <div className="desk-part-title">{lesson.title}</div>
                      <div className="desk-part-meta">
                        {mins !== null && <span>{mins} min</span>}
                        {hasVideo && !packReady && <span>· Video pack freezing…</span>}
                      </div>
                    </div>

                    <div className="sp-row">
                      {lesson.pdfs && lesson.pdfs.map((pdf) => (
                        <Button
                          key={pdf.id}
                          className={activePdf?.id === pdf.id ? "sp-btn--primary sp-btn--sm" : "sp-btn--sm"}
                          aria-label={`Open PDF ${pdf.title}`}
                          onClick={() => openLessonPdf(pdf)}
                        >
                          <FileText size={14} aria-hidden="true" />
                          {pdf.pages ? `${pdf.pages}p PDF` : "PDF"}
                        </Button>
                      ))}
                      {hasVideo ? (
                        <Button
                          className={isCurrent ? "sp-btn--primary sp-btn--sm" : "sp-btn--sm"}
                          aria-label={`Watch ${lesson.title}`}
                          onClick={() => openLessonVideo(lesson)}
                        >
                          <Play size={14} aria-hidden="true" />
                          {isCurrent ? "Playing" : "Watch"}
                        </Button>
                      ) : (
                        <Button
                          className="sp-btn--sm"
                          onClick={() => toggleDone(lesson.id, activeModel.course.id)}
                        >
                          {isDone ? "Done" : "Mark done"}
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>

          <div className="desk-module-nav">
            <Button
              disabled={selectedStopIndex === 0}
              onClick={() => {
                setSelectedStopIndex(selectedStopIndex - 1);
                setActiveLessonId(null);
                setPlayerPhase("idle");
                setPlayerSrc("");
                closeLessonPdf();
              }}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              Previous stop
            </Button>
            <Button
              className="sp-btn--primary"
              disabled={selectedStopIndex >= activeModel.stopsTotal - 1}
              onClick={() => {
                setSelectedStopIndex(selectedStopIndex + 1);
                setActiveLessonId(null);
                setPlayerPhase("idle");
                setPlayerSrc("");
                closeLessonPdf();
              }}
            >
              Next stop
              <ArrowRight size={15} aria-hidden="true" />
            </Button>
          </div>
        </section>
      </div>
    );
  }

  // View 2: Winding SVG Course Roadmap (matches desk.js roadmap())
  if (activeModel) {
    const packed = !activeModel.groups.some(
      (g) => (g.week !== undefined && g.week !== null) || g.label === "Bonus",
    );
    const cols = packed ? 3 : 4;
    const ROW = packed ? 148 : 158;
    const DIP = 30;
    const firstUndoneStopIdx = activeModel.stops.findIndex(
      (s) => !s.lessons.every((l) => doneIds.has(l.id)),
    );

    return (
      <div className="sp-stack" data-testid="sprout-roadmap-view">
        <div className="sp-row sp-row--between">
          <Button
            className="sp-btn--ghost sp-btn--sm"
            onClick={() => {
              setSelectedCourseId(null);
              setSelectedStopIndex(null);
            }}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            Back to courses
          </Button>
          <span className="sp-pill sp-pill--ok">
            <Snowflake size={13} aria-hidden="true" />
            {libsByLabel.has(activeModel.course.fridgeLabel)
              ? `${activeModel.videoCount} videos in Fridge`
              : "Catalog ready · videos freezing"}
          </span>
        </div>

        <section className="desk-roadmap-head">
          <div>
            <p className="desk-pill desk-pill-dark">COURSE ROADMAP</p>
            <h1>{activeModel.course.title}</h1>
            <p>
              {activeModel.lessonsDone} of {activeModel.lessonsTotal} lessons done
              {activeModel.next ? ` · Next: ${activeModel.next.title}` : " · Course complete!"}
            </p>
          </div>
          <div className="desk-roadmap-score">
            <div className="desk-ring">
              <svg viewBox="0 0 64 64" aria-hidden="true">
                <circle cx="32" cy="32" r="27" className="desk-ring-track" />
                <circle
                  cx="32"
                  cy="32"
                  r="27"
                  className="desk-ring-fill"
                  pathLength={100}
                  strokeDasharray={`${activeModel.stopPercent} 100`}
                />
              </svg>
              <strong>{activeModel.stopPercent}%</strong>
            </div>
            <small>
              {activeModel.stopsDone} / {activeModel.stopsTotal} stops
            </small>
          </div>
        </section>

        <div className="desk-road">
          {activeModel.groups.map((group, gIdx) => {
            const groupCols = Math.min(cols, Math.max(1, group.stops.length));
            const rows = Math.ceil(group.stops.length / groupCols);
            const height = rows * ROW + 24;
            const positions = group.stops.map((_, i) => {
              const r = Math.floor(i / groupCols);
              const c0 = i % groupCols;
              const c = r % 2 ? groupCols - 1 - c0 : c0;
              return {
                x: ((c + 0.5) / groupCols) * 1000,
                xp: ((c + 0.5) / groupCols) * 100,
                y: r * ROW + 42 + (c % 2 ? DIP : 0),
              };
            });

            const stopStates = group.stops.map((s) => {
              const globalIdx = activeModel.stops.indexOf(s);
              const allDone = s.lessons.length > 0 && s.lessons.every((l) => doneIds.has(l.id));
              const someDone = s.lessons.some((l) => doneIds.has(l.id));
              if (allDone) return "done" as const;
              if (someDone || globalIdx === firstUndoneStopIdx) return "current" as const;
              return "todo" as const;
            });

            const isWeek = /^Week\s+/.test(group.label);

            return (
              <section key={`${group.label}-${gIdx}`} className="desk-road-group">
                <div className="desk-road-label">
                  {isWeek ? (
                    <span className="desk-week">
                      <small>WEEK</small>
                      <b>{group.label.slice(5)}</b>
                    </span>
                  ) : (
                    <span className="desk-group-chip">
                      <MapIcon size={14} aria-hidden="true" />
                      <b>{group.label.toUpperCase()}</b>
                    </span>
                  )}
                  <span className="desk-road-rule" />
                </div>

                <div className="desk-road-stops" style={{ height }}>
                  <svg
                    viewBox={`0 0 1000 ${height}`}
                    preserveAspectRatio="none"
                    className="desk-road-svg"
                    aria-hidden="true"
                  >
                    {positions.slice(0, -1).map((a, i) => {
                      const b = positions[i + 1];
                      const mx = (a.x + b.x) / 2;
                      const d =
                        Math.abs(a.y - b.y) > ROW / 2
                          ? `M${a.x} ${a.y}L${b.x} ${b.y}`
                          : `M${a.x} ${a.y}C${mx} ${a.y} ${mx} ${b.y} ${b.x} ${b.y}`;
                      const segDone =
                        stopStates[i] === "done" &&
                        (stopStates[i + 1] === "done" || stopStates[i + 1] === "current");
                      return (
                        <path
                          key={i}
                          d={d}
                          className={segDone ? "desk-road-line done" : "desk-road-line"}
                          vectorEffect="non-scaling-stroke"
                        />
                      );
                    })}
                  </svg>

                  {group.stops.map((stop, i) => {
                    const pos = positions[i];
                    const globalIdx = activeModel.stops.indexOf(stop);
                    const state = stopStates[i];
                    return (
                      <button
                        key={`${stop.title}-${globalIdx}`}
                        type="button"
                        className={`desk-stop desk-stop-${state}`}
                        style={{ left: `${pos.xp}%`, top: `${pos.y}px` }}
                        onClick={() => setSelectedStopIndex(globalIdx)}
                      >
                        <span className="desk-node">
                          {state === "done" ? (
                            <Check size={20} aria-hidden="true" />
                          ) : (
                            <Play size={18} aria-hidden="true" />
                          )}
                        </span>
                        <span className="desk-stop-label">{stop.title}</span>
                        <span className="desk-stop-count">
                          {stop.lessons.length} {stop.lessons.length === 1 ? "part" : "parts"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}

          <div className="desk-road-end">
            <span className="desk-badge">
              <Trophy size={26} aria-hidden="true" />
            </span>
            <p style={{ margin: 0 }}>Complete every stop to finish this course</p>
          </div>
        </div>
      </div>
    );
  }

  // View 1: Course Library Grid (matches desk.js library())
  return (
    <section className="sp-stack" aria-labelledby="sprout-course-library-heading" data-testid="sprout-course-library">
      <div className="sp-row sp-row--between">
        <div>
          <p className="sp-eyebrow">COURSES · COZY FRIDGE</p>
          <h2 id="sprout-course-library-heading" style={{ margin: 0 }}>
            Course library ({models.length})
          </h2>
          <p className="sp-muted" style={{ margin: "4px 0 0" }}>
            Your encrypted courses and roadmaps streamed from Google Drive through the VPS hot cache. Open one to see its roadmap and video thumbnails.
          </p>
        </div>
        <span className="sp-pill sp-pill--ok">
          <Snowflake size={13} aria-hidden="true" />
          VPS Hot Cache
        </span>
      </div>

      <div className="desk-library">
        {models.map((m) => {
          const previewThumb = m.course.lessons.find((l) => l.videos[0]?.thumbPath)?.videos[0]?.thumbPath;
          const previewUrl = previewThumb && catalogBaseUrl
            ? safeMemberUrl(catalogBaseUrl, previewThumb)
            : null;
          const packReady = libsByLabel.has(m.course.fridgeLabel);

          return (
            <button
              key={m.course.id}
              type="button"
              className="desk-library-card"
              onClick={() => {
                setSelectedCourseId(m.course.id);
                setSelectedStopIndex(null);
              }}
            >
              <div className={`desk-thumb desk-thumb-${m.course.rank % 4}`}>
                {previewUrl && (
                  <img
                    className="desk-thumb-bg"
                    src={previewUrl}
                    alt=""
                    loading="lazy"
                    crossOrigin="anonymous"
                    onError={(e) => {
                      e.currentTarget.style.display = "none";
                    }}
                  />
                )}
                <span>{shortCourseTitle(m.course.title)}</span>
              </div>
              <div className="desk-library-body">
                <div className="sp-row sp-row--between">
                  <h3 className="desk-h4">{m.course.title}</h3>
                  <span className={packReady ? "sp-pill sp-pill--ok" : "sp-pill"}>
                    {packReady ? "In Fridge" : "Syncing"}
                  </span>
                </div>
                <p className="sp-muted" style={{ margin: 0 }}>
                  {m.stopsTotal} stops · {m.groups.length} sections · {m.videoCount} videos
                  {m.next ? ` · Next: ${m.next.title}` : ""}
                </p>
                <div className="desk-bar-meta">
                  <span>
                    {m.lessonsDone} / {m.lessonsTotal} lessons
                  </span>
                  <strong>{m.percent}%</strong>
                </div>
                <div
                  className="desk-bar"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={m.percent}
                >
                  <span style={{ width: `${m.percent}%` }} />
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
