import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ExternalLink, FileText, Film, Play, Snowflake, X } from "lucide-react";
import { fridgeApi, type FridgeLibraryItem, type FridgeMember, type FridgeTicket } from "../api";
import { loadFridgeCatalog } from "../fridgeData";
import {
  buildCourseModel,
  findCatalogLibrary,
  lessonKind,
  lessonMinutes,
  roadLayout,
  roadRows,
  shortCourse,
  type CatalogLesson,
  type CatalogPdf,
  type KindIcon,
  type RoadmapCourseModel,
  type RoadmapStop,
  type SproutFridgeCatalog,
  type StopState,
} from "../roadmapModel";

const READY_STATES = new Set(["filling", "hot"]);
const POLL_MS = 3500;
const MAX_POLLS = 36;
const WARM_THUMB_BATCH = 60;

// Exact SVG icon paths copied 1:1 from original Sprout `apps/web/src/components/ui/primitives.tsx`.
type DeskIconName =
  | KindIcon
  | "arrow"
  | "back"
  | "book"
  | "check"
  | "lock"
  | "map"
  | "sparkle"
  | "star"
  | "trophy";

function DeskIcon({ name, className = "desk-icon" }: { name: DeskIconName; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className}>
      {name === "arrow" && <path d="M5 12h14M13 6l6 6-6 6" />}
      {name === "back" && <path d="M15 6l-6 6 6 6" />}
      {name === "book" && <path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11" />}
      {name === "check" && <path d="M5 12l5 5 9-10" />}
      {name === "lock" && (
        <>
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </>
      )}
      {name === "map" && <path d="M9 4L3 6v14l6-2 6 2 6-2V4l-6 2zM9 4v14M15 6v14" />}
      {name === "trophy" && (
        <path d="M8 4h8v6a4 4 0 0 1-8 0zM8 6H4a4 4 0 0 0 4 5M16 6h4a4 4 0 0 1-4 5M12 14v4M8 21h8" />
      )}
      {name === "star" && (
        <path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L2.1 9.5l6.1-.9z" />
      )}
      {name === "sparkle" && (
        <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6" />
      )}
      {name === "headphones" && (
        <>
          <path d="M4 15v-3a8 8 0 0 1 16 0v3" />
          <rect x="3" y="14" width="5" height="7" rx="2" />
          <rect x="16" y="14" width="5" height="7" rx="2" />
        </>
      )}
      {name === "list" && <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />}
      {name === "quiz" && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1.5 1.1-1.5 2M12 17h.01" />
        </>
      )}
      {name === "mic" && (
        <>
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </>
      )}
      {name === "task" && <path d="M5 5h14v16H5zM9 5V3h6v2M9 11l2 2 4-4M9 17h6" />}
      {name === "video" && (
        <>
          <rect x="3" y="6" width="13" height="12" rx="2" />
          <path d="M16 10l5-3v10l-5-3" />
        </>
      )}
      {name === "page" && <path d="M6 3h9l4 4v14H6zM14 3v5h5" />}
    </svg>
  );
}

const STOP_STATE_TEXT: Record<StopState, string> = {
  done: "done",
  current: "current stop",
  started: "started",
  todo: "not started",
  unavailable: "not saved",
};

const PHONE_NODE_ICON: Record<StopState, DeskIconName> = {
  done: "check",
  current: "star",
  started: "book",
  todo: "book",
  unavailable: "lock",
};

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

// Exact `useWidth()` ResizeObserver from original Sprout `course-pages.tsx`.
function useRoadWidth() {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    if (node.clientWidth) setWidth(Math.round(node.clientWidth));
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { box, width };
}

function Ring({ percent }: { percent: number }) {
  return (
    <div className="desk-ring">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="32" r="27" className="desk-ring-track" />
        <circle
          cx="32"
          cy="32"
          r="27"
          className="desk-ring-fill"
          pathLength={100}
          strokeDasharray={`${percent} 100`}
        />
      </svg>
      <strong>{percent}%</strong>
    </div>
  );
}

function NodeProgressRing({ value }: { value: number }) {
  const percent = Math.max(0, Math.min(100, value));
  return (
    <span className={`ph-ring ph-ring-node${percent ? "" : " empty"}`} aria-hidden="true">
      <svg viewBox="0 0 36 36">
        <circle cx="18" cy="18" r="15.5" className="ph-ring-track" />
        <circle
          cx="18"
          cy="18"
          r="15.5"
          className="ph-ring-fill"
          pathLength={100}
          strokeDasharray={`${percent} 100`}
        />
      </svg>
    </span>
  );
}

function GroupChip({ label }: { label: string }) {
  if (label.startsWith("Week ")) {
    return (
      <span className="desk-week">
        <small>WEEK</small>
        <b>{label.slice(5)}</b>
      </span>
    );
  }
  return (
    <span className="desk-group-chip">
      <DeskIcon name="map" />
      <b>{label.toUpperCase()}</b>
    </span>
  );
}

// Exact `Road` component from original Sprout `course-pages.tsx`.
function WindingRoad({
  stops,
  cols,
  packed,
  onSelectStop,
}: {
  stops: readonly RoadmapStop[];
  cols: number;
  packed: boolean;
  onSelectStop: (index: number) => void;
}) {
  const road = roadRows(stops, cols, packed);
  return (
    <div className={`desk-road-stops${road.tall ? " is-tall" : ""}`}>
      <svg
        className="desk-road-svg"
        viewBox={`0 0 1000 ${road.viewHeight}`}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {road.lines.map((line) => (
          <path
            key={line.key}
            d={line.d}
            className={line.done ? "desk-road-line done" : "desk-road-line"}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      {road.rows.map((row, rowIndex) => (
        <div
          key={rowIndex}
          className={`desk-road-row desk-road-cols-${cols}${row.reverse ? " is-reverse" : ""}`}
        >
          {row.cells.map((cell) => {
            const stop = cell.stop;
            const iconName: DeskIconName =
              stop.state === "done" ? "check" : stop.state === "unavailable" ? "lock" : "book";
            return (
              <div key={stop.index} className={`desk-road-cell${cell.dip ? " is-dip" : ""}`}>
                <button
                  type="button"
                  className={`desk-stop desk-stop-${stop.state}`}
                  aria-label={
                    stop.title +
                    " · " +
                    STOP_STATE_TEXT[stop.state] +
                    (stop.total ? ` · ${stop.done} of ${stop.total} done` : "")
                  }
                  onClick={() => onSelectStop(stop.index)}
                >
                  {stop.state === "current" && <span className="desk-continue-tag">CONTINUE</span>}
                  <span className="desk-node">
                    <DeskIcon name={iconName} />
                  </span>
                  <span className="desk-stop-label">{stop.title}</span>
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// Exact `CoursePath` component from original Sprout `phone-home.tsx`.
function SteppingStonePath({
  model,
  onSelectStop,
  onOpenStopLesson,
  onOpenPdf,
}: {
  model: RoadmapCourseModel;
  onSelectStop: (index: number) => void;
  onOpenStopLesson: (stopIndex: number, lesson: CatalogLesson) => void;
  onOpenPdf: (stopIndex: number, pdf: CatalogPdf) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  let offset = 0;
  const spot = () => `ph-step ph-step-offset-${offset++ % 8}`;

  return (
    <section
      className="ph-path"
      data-testid="sprout-step-path"
      aria-label={`Course path: ${model.course.title}`}
    >
      {model.groups.map((group, index) => {
        const live = group.stops.filter((stop) => stop.state !== "unavailable").length;
        const complete = group.stops.filter((stop) => stop.state === "done").length;
        return (
          <div key={`${group.label}-${index}`} className={`ph-unit ph-unit-${index % 5}`}>
            <div className="ph-banner">
              <div>
                <p className="ph-banner-label">{group.label}</p>
                <h3>{group.stops[0]?.title ?? group.label}</h3>
              </div>
              {complete > 0 && (
                <span className="ph-banner-count">
                  {complete}/{live}
                </span>
              )}
            </div>
            <ol className="ph-nodes">
              {group.stops.flatMap((stop, position) => {
                const key = `stop-${stop.index}`;
                const show = expanded === key;
                const nextLesson = stop.lessons.find(
                  (lesson) => lesson.available !== false && !model.done.get(lesson.id),
                );
                const firstLesson =
                  nextLesson ?? stop.lessons.find((lesson) => lesson.available !== false);

                const items: React.ReactNode[] = [
                  <li
                    key={key}
                    className={
                      spot() +
                      (stop.state === "current" ? " is-current" : "") +
                      (show ? " has-pop" : "")
                    }
                  >
                    {(stop.state === "current" || stop.state === "started") && (
                      <NodeProgressRing
                        value={stop.total ? Math.round((stop.done / stop.total) * 100) : 0}
                      />
                    )}
                    {stop.state === "current" && (
                      <span className="ph-start" aria-hidden="true">
                        Start
                      </span>
                    )}
                    <button
                      type="button"
                      className={`ph-node ph-node-${stop.state}`}
                      aria-expanded={show}
                      aria-label={`${stop.title} · ${STOP_STATE_TEXT[stop.state]}`}
                      onClick={() => setExpanded(show ? null : key)}
                    >
                      <DeskIcon name={PHONE_NODE_ICON[stop.state]} className="ph-icon" />
                    </button>
                    {show && (
                      <div className={`ph-pop-card ph-pop-${stop.state}`}>
                        <p className="ph-eyebrow">{stop.groupLabel}</p>
                        <h3>{stop.title}</h3>
                        {firstLesson ? (
                          <>
                            <p>
                              {stop.done ? `${stop.done} of ${stop.total} parts done` : "Ready to start"}
                              {nextLesson ? ` · next: ${nextLesson.title}` : ""}
                            </p>
                            <button
                              type="button"
                              className="ph-cta ph-cta-small"
                              onClick={() => {
                                if (firstLesson.videos[0]?.fridgePath) {
                                  onOpenStopLesson(stop.index, firstLesson);
                                } else {
                                  onSelectStop(stop.index);
                                }
                              }}
                            >
                              {stop.state === "done"
                                ? "Practise again"
                                : stop.done
                                  ? "Continue"
                                  : "Start"}{" "}
                              <DeskIcon name="arrow" className="ph-icon" />
                            </button>
                            <button
                              type="button"
                              className="ph-pop-more"
                              onClick={() => onSelectStop(stop.index)}
                            >
                              All parts
                            </button>
                            {stop.lessons
                              .filter((item) => item.available !== false && item.pdfs?.length)
                              .map((item) => (
                                <button
                                  key={item.id}
                                  type="button"
                                  className="ph-pop-more ph-pop-pdf"
                                  onClick={() => onOpenPdf(stop.index, item.pdfs![0])}
                                >
                                  <DeskIcon name="page" className="ph-icon" />
                                  <span>
                                    {item.pdfs!.length > 1
                                      ? `${item.pdfs!.length} PDFs · ${item.title}`
                                      : `PDF · ${item.pdfs![0].title}`}
                                  </span>
                                </button>
                              ))}
                          </>
                        ) : (
                          <p>These pages were not saved from the course.</p>
                        )}
                      </div>
                    )}
                  </li>,
                ];

                if ((position + 1) % 3 === 0 && position + 1 < group.stops.length) {
                  const groupStops = group.stops.slice(position - 2, position + 1);
                  const ready =
                    groupStops.every(
                      (item) => item.state === "done" || item.state === "unavailable",
                    ) && groupStops.some((item) => item.state === "done");
                  const chest = `chest-${stop.index}`;
                  const isOpen = expanded === chest;
                  items.push(
                    <li
                      key={chest}
                      className={`${spot()} ph-step-chest${isOpen ? " has-pop" : ""}`}
                    >
                      <button
                        type="button"
                        className={`ph-chest${ready ? " ready" : ""}`}
                        aria-expanded={isOpen}
                        aria-label={ready ? "Practise the last three stops" : "Review chest"}
                        onClick={() => setExpanded(isOpen ? null : chest)}
                      >
                        <DeskIcon name={ready ? "sparkle" : "lock"} className="ph-icon" />
                      </button>
                      {isOpen && (
                        <div className="ph-pop-card">
                          <h3>Review chest</h3>
                          <p>
                            {ready
                              ? `You completed ${groupStops.map((item) => item.title).join(", ")}. Revisit any stop or drill in Speak.`
                              : `Finish ${groupStops.map((item) => item.title).join(", ")} to unlock a quick review.`}
                          </p>
                        </div>
                      )}
                    </li>,
                  );
                }

                return items;
              })}
              <li className={`${spot()} ph-step-trophy`}>
                <span className={`ph-trophy${complete > 0 && complete === live ? " won" : ""}`}>
                  <DeskIcon name="trophy" className="ph-icon" />
                </span>
              </li>
            </ol>
          </div>
        );
      })}
    </section>
  );
}

interface FridgeCourseStudioProps {
  fridgeItems: FridgeLibraryItem[];
  userId: string | null;
  completedLessons?: string[];
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  onJumpSpeak?: () => void;
  initialMode?: "courses" | "roadmap";
}

export function FridgeCourseStudio({
  fridgeItems,
  userId,
  completedLessons,
  onToggleLessonDone,
  onJumpSpeak,
  initialMode = "courses",
}: FridgeCourseStudioProps) {
  const catalogLib = useMemo(() => findCatalogLibrary(fridgeItems), [fridgeItems]);
  const libsByLabel = useMemo(
    () => new Map(fridgeItems.map((item) => [item.label, item])),
    [fridgeItems],
  );

  const [catalog, setCatalog] = useState<SproutFridgeCatalog | null>(null);
  const [catalogBaseUrl, setCatalogBaseUrl] = useState<string>("");
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "thawing" | "ready" | "error">("idle");
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogRetryTick, setCatalogRetryTick] = useState(0);
  const catalogLibId = catalogLib?.library_id ?? null;
  const [doneIds, setDoneIds] = useState<Set<string>>(() =>
    completedLessons !== undefined ? new Set(completedLessons) : loadDoneSet(userId),
  );

  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(null);
  const [selectedStopIndex, setSelectedStopIndex] = useState<number | null>(null);
  const [roadmapStyle, setRoadmapStyle] = useState<"road" | "path">(() =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 720px)").matches
      ? "path"
      : "road",
  );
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
  const { box: roadBoxRef, width: roadWidth } = useRoadWidth();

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

  // Fetch catalog.json from sprout-catalog in Fridge (cached across tab switches, auto-warms if cold).
  useEffect(() => {
    if (!catalogLibId) {
      setCatalog(null);
      setCatalogStatus("idle");
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      setCatalogStatus("loading");
      setCatalogError(null);
      try {
        const { catalog: parsed, baseUrl } = await loadFridgeCatalog(catalogLibId, {
          forceRefresh: catalogRetryTick > 0,
          signal: controller.signal,
          onThawing: () => {
            if (!cancelled) setCatalogStatus("thawing");
          },
        });
        if (cancelled) return;
        setCatalogBaseUrl(baseUrl);
        setCatalog(parsed);
        setCatalogStatus("ready");
        if (initialMode === "roadmap" && parsed.courses.length > 0) {
          setSelectedCourseId((prev) => prev ?? parsed.courses[0].id);
        }
      } catch (err) {
        if (!cancelled) {
          setCatalogStatus("error");
          setCatalogError(err instanceof Error ? err.message : "Could not load Sprout catalog");
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [catalogLibId, catalogRetryTick, initialMode]);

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

  // Warm thumbnails in the background for visible module stop (or course library preview).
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

  const openLessonVideo = useCallback((lesson: CatalogLesson) => {
    pollsRef.current = 0;
    setPlayerAttempt(0);
    setPlayerError(null);
    setPlayerSrc("");
    setPlayerMember(undefined);
    setActiveLessonId(lesson.id);
    setPlayerPhase("opening");
  }, []);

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

  const resetStopMedia = useCallback(() => {
    setActiveLessonId(null);
    setPlayerPhase("idle");
    setPlayerSrc("");
    setPlayerError(null);
    setPlayerMember(undefined);
    closeLessonPdf();
  }, [closeLessonPdf]);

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
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">COURSES · COZY FRIDGE</p>
            <h2 style={{ margin: 0 }}>Could not load Sprout catalog</h2>
          </div>
          <Button
            className="sp-btn--primary sp-btn--sm"
            onClick={() => setCatalogRetryTick((n) => n + 1)}
          >
            Retry
          </Button>
        </div>
        <div className="sp-alert" role="alert">
          {catalogError || "Catalog unavailable"}
        </div>
        <p className="sp-muted" style={{ margin: 0 }}>
          If your course archive was cold in Google Drive, make sure a machine running <code>fridge serve</code> is online and click Retry.
        </p>
      </section>
    );
  }

  // View 3: Course Stop (Module) Page — matches original `CourseStop` in `course-pages.tsx` 1:1
  if (activeModel && activeStop && selectedStopIndex !== null) {
    const before = activeModel.stops[activeStop.index - 1];
    const after = activeModel.stops[activeStop.index + 1];
    const activeLessonIdx = activeLesson
      ? activeStop.lessons.findIndex((l) => l.id === activeLesson.id)
      : -1;

    return (
      <div className="desk-view desk-stop-page" data-testid="sprout-module-view">
        <button
          type="button"
          className="desk-back"
          onClick={() => {
            setSelectedStopIndex(null);
            resetStopMedia();
          }}
        >
          <DeskIcon name="book" />
          <span>Course roadmap</span>
        </button>

        <div className="desk-module-head">
          <span className="label-tag">{activeStop.groupLabel.toUpperCase()}</span>
          <h1 tabIndex={-1}>{activeStop.title}</h1>
          <p className="desk-muted">
            {activeStop.total
              ? `${activeStop.done} of ${activeStop.total} parts complete`
              : "These pages were not saved from the course."}
          </p>
        </div>

        {onJumpSpeak && (
          <button type="button" className="desk-link" onClick={onJumpSpeak}>
            <DeskIcon name="mic" />
            <span>Drill this stop in Speak · Tone Mirror &amp; Ear Review</span>
            <DeskIcon name="arrow" />
          </button>
        )}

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
                  <DeskIcon name="check" />
                  {doneIds.has(activeLesson.id) ? "Completed" : "Mark done"}
                </Button>
              </div>
            </div>

            {activeLesson.pdfs && activeLesson.pdfs.length > 0 && (
              <div className="sp-row">
                {activeLesson.pdfs.map((pdf) => (
                  <Button key={pdf.id} className="sp-btn--sm" onClick={() => openLessonPdf(pdf)}>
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
                  <DeskIcon name="back" />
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
                  <DeskIcon name="arrow" />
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
                  <a className="sp-btn sp-btn--sm" href={pdfSrc} target="_blank" rel="noreferrer">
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
            const { kind, label, icon } = lessonKind(lesson);
            const mins = lessonMinutes(lesson);
            const isDone = Boolean(activeModel.done.get(lesson.id));
            const isCurrent = activeModel.next?.id === lesson.id || activeLessonId === lesson.id;
            const isAvail = lesson.available !== false;
            const video = lesson.videos[0];
            const thumbUrl =
              video?.thumbPath && catalogBaseUrl ? safeMemberUrl(catalogBaseUrl, video.thumbPath) : null;
            const hasVideo = Boolean(video?.fridgePath);
            const packReady = libsByLabel.has(activeModel.course.fridgeLabel);

            return (
              <li
                key={lesson.id}
                className={
                  `desk-part desk-part-${kind}` +
                  (isDone ? " is-done" : isCurrent ? " is-current" : "") +
                  (isAvail ? "" : " is-missing")
                }
              >
                <div className="desk-part-card">
                  <button
                    type="button"
                    className="desk-part-dot"
                    aria-label={isDone ? `Mark ${lesson.title} incomplete` : `Mark ${lesson.title} done`}
                    onClick={() => toggleDone(lesson.id, activeModel.course.id)}
                  >
                    <DeskIcon name={isDone ? "check" : icon} />
                  </button>

                  {hasVideo ? (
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
                  ) : (
                    <span className="desk-part-type-col">{label.toUpperCase()}</span>
                  )}

                  <div className="desk-part-main">
                    {hasVideo && <span className="desk-part-type">{label.toUpperCase()}</span>}
                    <span className="desk-part-title">{lesson.title}</span>
                    {hasVideo && !packReady && (
                      <span className="desk-muted">Video pack freezing…</span>
                    )}
                  </div>

                  <span className="desk-part-meta">
                    {mins !== null && <small>{mins} min</small>}
                    {isDone ? (
                      <span className="desk-status desk-status-done">Done</span>
                    ) : isCurrent ? (
                      <span className="desk-status desk-status-current">Current</span>
                    ) : !isAvail ? (
                      <span className="desk-status desk-status-missing">Not saved</span>
                    ) : null}
                    {lesson.pdfs &&
                      lesson.pdfs.map((pdf) => (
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
                    {hasVideo && isAvail ? (
                      <Button
                        className={activeLessonId === lesson.id ? "sp-btn--primary sp-btn--sm" : "sp-btn--sm"}
                        aria-label={`Watch ${lesson.title}`}
                        onClick={() => openLessonVideo(lesson)}
                      >
                        <Play size={14} aria-hidden="true" />
                        {activeLessonId === lesson.id ? "Playing" : "Watch"}
                      </Button>
                    ) : null}
                  </span>
                </div>
              </li>
            );
          })}
        </ol>

        <nav className="desk-module-nav" aria-label="Stops">
          {before ? (
            <button
              type="button"
              className="desk-link"
              onClick={() => {
                setSelectedStopIndex(before.index);
                resetStopMedia();
              }}
            >
              <DeskIcon name="back" />
              <span>{before.title}</span>
            </button>
          ) : (
            <span />
          )}
          {after && (
            <button
              type="button"
              className="desk-link"
              onClick={() => {
                setSelectedStopIndex(after.index);
                resetStopMedia();
              }}
            >
              <span>{after.title}</span>
              <DeskIcon name="arrow" />
            </button>
          )}
        </nav>
      </div>
    );
  }

  // View 2: Course Roadmap (exact 1:1 original `CourseRoadmap` + `CoursePath` toggle & course switcher)
  if (activeModel) {
    const { packed, per, cols } = roadLayout(activeModel, roadWidth || 900);
    const complete = activeModel.stopsTotal > 0 && activeModel.stopsDone === activeModel.stopsTotal;

    return (
      <div className="desk-view" data-testid="sprout-roadmap-view">
        <div className="desk-roadmap-bar">
          <div className="desk-roadmap-bar-left">
            <button
              type="button"
              className="desk-back"
              onClick={() => {
                setSelectedCourseId(null);
                setSelectedStopIndex(null);
              }}
            >
              <DeskIcon name="book" />
              <span>All courses</span>
            </button>
            {models.length > 1 && (
              <nav className="desk-course-tabs" aria-label="Switch course roadmap">
                {models.map((entry) => (
                  <button
                    key={entry.course.id}
                    type="button"
                    className="desk-course-tab"
                    aria-current={entry.course.id === activeModel.course.id ? "page" : undefined}
                    onClick={() => {
                      setSelectedCourseId(entry.course.id);
                      setSelectedStopIndex(null);
                      resetStopMedia();
                    }}
                  >
                    <DeskIcon name="map" />
                    <span>{shortCourse(entry.course.title)}</span>
                  </button>
                ))}
              </nav>
            )}
          </div>

          <div className="sp-seg" role="group" aria-label="Roadmap layout">
            <button
              type="button"
              data-active={roadmapStyle === "road"}
              aria-pressed={roadmapStyle === "road"}
              onClick={() => setRoadmapStyle("road")}
            >
              Roadmap
            </button>
            <button
              type="button"
              data-active={roadmapStyle === "path"}
              aria-pressed={roadmapStyle === "path"}
              onClick={() => setRoadmapStyle("path")}
            >
              Step path
            </button>
          </div>
        </div>

        <section className="desk-roadmap-head">
          <div>
            <span className="label-on-dark">COURSE ROADMAP</span>
            <h1 tabIndex={-1}>{activeModel.course.title}</h1>
            <p>
              {`${activeModel.lessonsDone} of ${activeModel.lessonsTotal} saved lessons done`}
              {activeModel.next ? `. Next: ${activeModel.next.title}.` : "."}
            </p>
          </div>
          <div className="desk-roadmap-score">
            <Ring percent={activeModel.stopPercent} />
            <small>
              {activeModel.stopsDone} / {activeModel.stopsTotal} stops
            </small>
          </div>
        </section>

        {roadmapStyle === "path" ? (
          <SteppingStonePath
            model={activeModel}
            onSelectStop={(idx) => {
              setSelectedStopIndex(idx);
              resetStopMedia();
            }}
            onOpenStopLesson={(idx, lesson) => {
              setSelectedStopIndex(idx);
              openLessonVideo(lesson);
            }}
            onOpenPdf={(idx, pdf) => {
              setSelectedStopIndex(idx);
              openLessonPdf(pdf);
            }}
          />
        ) : (
          <div
            ref={roadBoxRef}
            className={`desk-road${packed ? ` desk-road-packed desk-road-per-${per}` : ""}`}
          >
            {activeModel.groups.map((group) => (
              <section
                key={`${group.label}-${group.stops[0]?.index ?? 0}`}
                className="desk-road-group"
              >
                <div className="desk-road-label">
                  <GroupChip label={group.label} />
                  <span className="desk-road-rule" />
                </div>
                <WindingRoad
                  stops={group.stops}
                  cols={packed ? Math.min(cols, Math.max(1, group.stops.length)) : cols}
                  packed={packed}
                  onSelectStop={(idx) => {
                    setSelectedStopIndex(idx);
                    resetStopMedia();
                  }}
                />
              </section>
            ))}
            <div className="desk-road-end">
              <span className={`desk-badge ${complete ? "desk-badge-amber" : "desk-badge-gray"}`}>
                <DeskIcon name="trophy" />
              </span>
              <p>Complete every stop to finish this course</p>
            </div>
          </div>
        )}
      </div>
    );
  }

  // View 1: Course Library Grid — matches original `CourseLibrary` in `course-pages.tsx` 1:1
  return (
    <section
      className="desk-view"
      aria-labelledby="sprout-course-library-heading"
      data-testid="sprout-course-library"
    >
      <div className="desk-head">
        <p className="desk-eyebrow">COURSES</p>
        <h1 id="sprout-course-library-heading" tabIndex={-1}>
          Course library
        </h1>
        <p className="desk-lead">
          Your saved courses and how far you are. Open one to see its roadmap.
        </p>
      </div>

      <div className="desk-library">
        {models.map((m) => {
          const previewThumb = m.course.lessons.find((l) => l.videos[0]?.thumbPath)?.videos[0]?.thumbPath;
          const previewUrl =
            previewThumb && catalogBaseUrl ? safeMemberUrl(catalogBaseUrl, previewThumb) : null;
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
              <div className={`desk-thumb desk-thumb-${m.course.rank % 4}`} aria-hidden="true">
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
                <span>{shortCourse(m.course.title)}</span>
              </div>
              <div className="desk-library-body">
                <div className="sp-row sp-row--between">
                  <h2 className="desk-h4">{m.course.title}</h2>
                  <span className={packReady ? "sp-pill sp-pill--ok" : "sp-pill"}>
                    {packReady ? "In Fridge" : "Syncing"}
                  </span>
                </div>
                <p className="desk-muted">
                  {m.stopsTotal} stops · {m.groups.length} sections
                  {m.next ? ` · Next: ${m.next.title}` : ""}
                </p>
                <div className="desk-bar-meta">
                  <span>
                    {m.lessonsDone} / {m.lessonsTotal} lessons
                  </span>
                  <strong>{m.percent}%</strong>
                </div>
                <svg
                  width="100%"
                  height="7"
                  preserveAspectRatio="none"
                  className="desk-bar"
                  viewBox="0 0 100 7"
                  role="progressbar"
                  aria-label={`${m.course.title} progress`}
                  aria-valuenow={m.percent}
                >
                  <rect width={m.percent} height="7" />
                </svg>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
