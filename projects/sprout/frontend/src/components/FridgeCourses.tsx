import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowUpRight, FileText, Headphones, Play } from "lucide-react";
import { fridgeApi, type FridgeLibraryItem, type FridgeMember, type FridgeTicket } from "../api";
import { isSafeFridgeBaseUrl, safeFridgeMemberUrl } from "../fridgeData";
import {
  cleanLibraryLabel,
  cleanMediaFileName,
  friendlyMediaError,
  isHiddenMediaPath,
  SLOW_MEDIA_NOTICE,
} from "../library/displayText";
import { extraMediaKey } from "../library/playbackStore";
import { FridgeAudio } from "./FridgeAudio";
import { FridgeVideo } from "./FridgeVideo";
import "../journey/journey.css";
import "../library/library.css";

const READY_STATES = new Set(["filling", "hot"]);
const POLL_MS = 4000;
const MAX_POLLS = 30;
const MAX_MEDIA_RETRIES = 3;

function isIsolatedContentOrigin(ticket: FridgeTicket): boolean {
  if (typeof ticket.content_origin_isolated === "boolean") {
    return ticket.content_origin_isolated;
  }
  try {
    const host = new URL(ticket.base_url).hostname.toLowerCase();
    return !host.startsWith("api.");
  } catch {
    return false;
  }
}

function mediaKind(contentType: string): "video" | "audio" | "image" | "pdf" | "other" {
  const bare = (contentType || "").split(";", 1)[0].trim().toLowerCase();
  if (bare.startsWith("video/")) return "video";
  if (bare.startsWith("audio/")) return "audio";
  if (bare.startsWith("image/")) return "image";
  if (bare === "application/pdf") return "pdf";
  return "other";
}

function matchingSubtitle(members: FridgeMember[], videoPath: string): FridgeMember | undefined {
  const dot = videoPath.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const stem = videoPath.slice(0, dot).toLowerCase();
  return members.find((m) => {
    const lower = m.path.toLowerCase();
    return lower === `${stem}.vtt` || (lower.startsWith(`${stem}.`) && lower.endsWith(".vtt"));
  });
}

interface FridgeCoursesProps {
  items: FridgeLibraryItem[];
  userId?: string | null;
}

export function FridgeCourses({ items, userId = null }: FridgeCoursesProps) {
  const [selectedId, setSelectedId] = useState<string>(items[0]?.library_id ?? "");
  const [members, setMembers] = useState<FridgeMember[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "opening" | "thawing" | "playing" | "failed">("idle");
  const [src, setSrc] = useState("");
  const [subtitleSrc, setSubtitleSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [siteStatus, setSiteStatus] = useState<string | null>(null);
  const [resumeSeekSec, setResumeSeekSec] = useState<number | undefined>(undefined);
  const ticketsRef = useRef<Map<string, FridgeTicket>>(new Map());
  const pollsRef = useRef(0);
  const mediaErrorsRef = useRef(0);
  const forceRefreshRef = useRef(false);
  const lastTimeRef = useRef(0);
  const startNowRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (items.length > 0 && !items.some((it) => it.library_id === selectedId)) {
      setSelectedId(items[0].library_id);
    }
  }, [items, selectedId]);

  const activeCourse = items.find((it) => it.library_id === selectedId) ?? items[0] ?? null;

  const getTicket = useCallback(async (libraryId: string, forceRefresh = false): Promise<FridgeTicket> => {
    if (!forceRefresh) {
      const held = ticketsRef.current.get(libraryId);
      if (held && isSafeFridgeBaseUrl(held.base_url) && Date.parse(held.expires_at) - Date.now() > 60_000) {
        return held;
      }
    }
    const issued = await fridgeApi.ticket(libraryId);
    if (!issued || !isSafeFridgeBaseUrl(issued.base_url)) {
      throw new Error("unusable");
    }
    ticketsRef.current.set(libraryId, issued);
    return issued;
  }, []);

  const loadMembers = useCallback(async (libraryId: string, cursor?: string) => {
    if (!cursor) setLoadingMembers(true);
    setError(null);
    try {
      const page = await fridgeApi.members(libraryId, cursor);
      setMembers((prev) => (cursor ? [...prev, ...page.members] : page.members));
      setNextCursor(page.next);
    } catch (err) {
      setError(friendlyMediaError(err, "courses"));
    } finally {
      if (!cursor) setLoadingMembers(false);
    }
  }, []);

  useEffect(() => {
    if (!activeCourse) return;
    pollsRef.current = 0;
    mediaErrorsRef.current = 0;
    forceRefreshRef.current = false;
    lastTimeRef.current = 0;
    setResumeSeekSec(undefined);
    setActivePath(null);
    setPhase("idle");
    setSrc("");
    setSubtitleSrc(null);
    setSiteStatus(null);
    setMembers([]);
    setNextCursor(null);
    void loadMembers(activeCourse.library_id);
  }, [activeCourse?.library_id, loadMembers]);

  const refreshMembers = useCallback(async (): Promise<FridgeMember[] | null> => {
    if (!activeCourse) return null;
    try {
      const page = await fridgeApi.members(activeCourse.library_id);
      if (!mountedRef.current) return null;
      setMembers((prev) => {
        const updated = new Map(page.members.map((m) => [m.path, m]));
        const merged = prev.map((m) => updated.get(m.path) ?? m);
        for (const m of page.members) {
          if (!prev.some((existing) => existing.path === m.path)) merged.push(m);
        }
        return merged;
      });
      return page.members;
    } catch {
      return null;
    }
  }, [activeCourse]);

  const playableLessons = useMemo(
    () =>
      members.filter((m) => {
        const k = mediaKind(m.content_type);
        return (k === "video" || k === "audio" || k === "pdf") && !isHiddenMediaPath(m.path);
      }),
    [members],
  );

  const activeMember = activePath ? members.find((m) => m.path === activePath) ?? null : null;
  const activeSubtitle = activeMember && mediaKind(activeMember.content_type) === "video"
    ? matchingSubtitle(members, activeMember.path)
    : undefined;

  const openLesson = useCallback((member: FridgeMember, startNow = false) => {
    startNowRef.current = startNow;
    pollsRef.current = 0;
    mediaErrorsRef.current = 0;
    forceRefreshRef.current = false;
    lastTimeRef.current = 0;
    setResumeSeekSec(undefined);
    setAttempt(0);
    setError(null);
    setSrc("");
    setSubtitleSrc(null);
    setActivePath(member.path);
    setPhase("opening");
  }, []);

  const retryActiveLesson = useCallback((resumeAtSec?: number) => {
    const keepSec =
      typeof resumeAtSec === "number" && Number.isFinite(resumeAtSec) && resumeAtSec > 0
        ? resumeAtSec
        : lastTimeRef.current;
    pollsRef.current = 0;
    mediaErrorsRef.current = 0;
    forceRefreshRef.current = true;
    setResumeSeekSec(keepSec > 0 ? keepSec : undefined);
    setError(null);
    setSrc("");
    setSubtitleSrc(null);
    setAttempt((n) => n + 1);
    setPhase("opening");
  }, []);

  useEffect(() => {
    if (phase !== "opening" || !activeCourse || !activeMember) return;
    let cancelled = false;
    const forceRefresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    (async () => {
      try {
        const toWarm = [activeMember, activeSubtitle]
          .filter((member): member is FridgeMember => member?.state === "cold")
          .map((member) => member.path);
        const [ticket] = await Promise.all([
          getTicket(activeCourse.library_id, forceRefresh),
          toWarm.length > 0 ? fridgeApi.warm(activeCourse.library_id, toWarm) : null,
        ]);
        if (cancelled) return;
        const mediaUrl = safeFridgeMemberUrl(ticket.base_url, activeMember.path);
        if (!mediaUrl) {
          setPhase("failed");
          setError(friendlyMediaError(null, "lesson"));
          return;
        }
        setSrc(mediaUrl);
        if (activeSubtitle) {
          const subUrl = safeFridgeMemberUrl(ticket.base_url, activeSubtitle.path);
          if (subUrl) setSubtitleSrc(subUrl);
        }
        if (mediaKind(activeMember.content_type) === "video") {
          setPhase("playing");
          void refreshMembers();
          return;
        }
        if (toWarm.length > 0) await refreshMembers();
        if (!cancelled) {
          setPhase(READY_STATES.has(activeMember.state) ? "playing" : "thawing");
        }
      } catch (err) {
        if (!cancelled) {
          setPhase("failed");
          setError(friendlyMediaError(err, "lesson"));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [phase, attempt, activeCourse, activeMember, activeSubtitle, getTicket, refreshMembers]);

  useEffect(() => {
    if (phase !== "thawing") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      pollsRef.current += 1;
      if (pollsRef.current > MAX_POLLS) {
        setPhase("failed");
        setError(SLOW_MEDIA_NOTICE);
        return;
      }
      void refreshMembers();
      setAttempt((n) => n + 1);
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [phase, attempt, refreshMembers]);

  useEffect(() => {
    if (phase === "thawing" && activeMember && READY_STATES.has(activeMember.state)) {
      if (lastTimeRef.current > 0) setResumeSeekSec(lastTimeRef.current);
      setPhase("playing");
    }
  }, [phase, activeMember]);

  const handleMediaError = useCallback(() => {
    if (!activeCourse || !activeMember) return;
    if (lastTimeRef.current > 0) setResumeSeekSec(lastTimeRef.current);
    mediaErrorsRef.current += 1;
    if (mediaErrorsRef.current > MAX_MEDIA_RETRIES) {
      setPhase("failed");
      setError("This did not play. Try again in a moment.");
      return;
    }
    const pathAtError = activeMember.path;
    void (async () => {
      try {
        const [ticket, latestMembers] = await Promise.all([
          getTicket(activeCourse.library_id, true),
          refreshMembers(),
        ]);
        if (!mountedRef.current) return;
        const freshUrl = safeFridgeMemberUrl(ticket.base_url, pathAtError);
        if (!freshUrl) {
          setPhase("failed");
          setError(friendlyMediaError(null, "lesson"));
          return;
        }
        setSrc(freshUrl);
        if (activeSubtitle) {
          const subUrl = safeFridgeMemberUrl(ticket.base_url, activeSubtitle.path);
          if (subUrl) setSubtitleSrc(subUrl);
        }
        const latest = latestMembers?.find((m) => m.path === pathAtError) ?? activeMember;
        if (latest.state === "cold") {
          await fridgeApi.warm(activeCourse.library_id, [pathAtError]);
          if (!mountedRef.current) return;
          setAttempt((n) => n + 1);
          setPhase("thawing");
        } else if (READY_STATES.has(latest.state)) {
          setAttempt((n) => n + 1);
          setPhase("playing");
        } else {
          setAttempt((n) => n + 1);
          setPhase("thawing");
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setPhase("failed");
        setError(friendlyMediaError(err, "lesson"));
      }
    })();
  }, [activeCourse, activeMember, activeSubtitle, getTicket, refreshMembers]);

  const isInteractiveCourse = activeCourse ? activeCourse.kind === "site" || activeCourse.kind === "game" : false;
  const siteEntryPath = useMemo(() => {
    if (!activeCourse || !isInteractiveCourse) return "";
    if (activeCourse.entry) return activeCourse.entry;
    return members.find((m) => m.path.toLowerCase() === "index.html" || m.path.toLowerCase().endsWith("/index.html"))?.path ?? "";
  }, [activeCourse, isInteractiveCourse, members]);

  const openInteractiveCourse = useCallback(async () => {
    if (!activeCourse || !siteEntryPath) return;
    setError(null);
    setSiteStatus(null);
    const opened = window.open("", "_blank");
    if (opened) opened.opener = null;
    try {
      const ticket = await getTicket(activeCourse.library_id);
      if (!isIsolatedContentOrigin(ticket)) {
        opened?.close();
        setSiteStatus("This course cannot open here yet.");
        return;
      }
      const entryUrl = safeFridgeMemberUrl(ticket.base_url, siteEntryPath);
      if (!entryUrl) {
        opened?.close();
        setError("This course cannot be opened.");
        return;
      }
      const entryMember = members.find((m) => m.path === siteEntryPath);
      if (entryMember?.state === "cold") {
        await fridgeApi.warm(activeCourse.library_id, [siteEntryPath]);
        await refreshMembers();
      }
      if (opened) opened.location.href = entryUrl;
      else window.open(entryUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      opened?.close();
      setError(friendlyMediaError(err, "courses"));
    }
  }, [activeCourse, siteEntryPath, getTicket, members, refreshMembers]);

  if (!activeCourse) return null;

  const lessonIdx = activeMember ? playableLessons.findIndex((m) => m.path === activeMember.path) : -1;
  const activeKind = activeMember ? mediaKind(activeMember.content_type) : "other";
  const nextMember = lessonIdx >= 0 ? playableLessons[lessonIdx + 1] : undefined;
  const openAudioBeside = (command: "next" | "previous") => {
    const audio = playableLessons.filter((member) => mediaKind(member.content_type) === "audio");
    const member = audio[audio.findIndex(({ path }) => path === activePath) + (command === "next" ? 1 : -1)];
    if (member) openLesson(member, true);
    return member !== undefined;
  };
  const activeTitle = activeMember ? cleanMediaFileName(activeMember.path, `Lesson ${lessonIdx + 1}`) : "";

  return (
    <section className="sf-more" aria-labelledby="more-courses">
      <h2 id="more-courses">More of your courses</h2>
      {items.length > 1 && (
        <div className="sf-more-picks">
          {items.map((course, idx) => (
            <Button
              key={course.library_id}
              className="jn-pill"
              aria-pressed={course.library_id === activeCourse.library_id}
              onClick={() => setSelectedId(course.library_id)}
            >
              {cleanLibraryLabel(course.label, `Course ${idx + 1}`)}
            </Button>
          ))}
        </div>
      )}

      {error && !activeMember && <p className="sf-notice" role="alert">{error}</p>}

      <div className="sf-more-card">
        <header>
          <h3>{cleanLibraryLabel(activeCourse.label, "Course")}</h3>
          {isInteractiveCourse && (
            <Button className="sf-btn" disabled={!siteEntryPath} onClick={() => void openInteractiveCourse()}>
              Open course <ArrowUpRight size={18} aria-hidden="true" />
            </Button>
          )}
        </header>
        {siteStatus && <p role="status">{siteStatus}</p>}

        {activeMember && (
          <div className={activeKind === "video" ? "sp-fridge-stage" : "sp-stack"} aria-label="Lesson player">
            <strong className="cl-lesson-title">{activeTitle}</strong>
            {phase === "opening" && <p role="status">Opening the lesson</p>}
            {phase === "thawing" && (
              <div className="cl-player-status" role="status">
                <p>Getting this lesson out of the Fridge. It starts by itself.</p>
                <Button className="cl-player-btn" onClick={() => retryActiveLesson()}>
                  Try again
                </Button>
              </div>
            )}
            {phase === "failed" && error && (
              <div className="cl-alert-box" role="alert">
                <p>{error}</p>
                <Button className="cl-player-btn" onClick={() => retryActiveLesson()}>
                  Try again
                </Button>
              </div>
            )}
            {phase === "playing" && src && (
              activeKind === "video" ? (
                <FridgeVideo
                  key={`${activeMember.path}#${attempt}`}
                  src={src}
                  testId="sprout-fridge-video"
                  title={activeTitle}
                  userId={userId}
                  mediaKey={extraMediaKey(activeCourse.library_id, activeMember.path)}
                  initialTimeSec={resumeSeekSec}
                  nextUp={
                    nextMember
                      ? {
                          label: "Next lesson",
                          title: cleanMediaFileName(nextMember.path, `Lesson ${lessonIdx + 2}`),
                          onPlay: () => openLesson(nextMember),
                        }
                      : null
                  }
                  onTimeChange={(seconds) => {
                    lastTimeRef.current = seconds;
                  }}
                  onReady={() => void refreshMembers()}
                  onError={handleMediaError}
                  onRetry={retryActiveLesson}
                >
                  {subtitleSrc && <track kind="subtitles" src={subtitleSrc} label="Subtitles" default />}
                </FridgeVideo>
              ) : activeKind === "audio" ? (
                <FridgeAudio
                  key={`${activeMember.path}#${attempt}`}
                  src={src}
                  id={extraMediaKey(activeCourse.library_id, activeMember.path)}
                  title={activeTitle}
                  artist={cleanLibraryLabel(activeCourse.label, "Sprout")}
                  startNow={startNowRef.current}
                  onRemote={openAudioBeside}
                  onError={handleMediaError}
                />
              ) : (
                <iframe
                  key={`${activeMember.path}#${attempt}`}
                  className="sp-fridge-pdf"
                  src={src}
                  title={activeTitle}
                  data-testid="sprout-fridge-pdf"
                />
              )
            )}
            {playableLessons.length > 1 && lessonIdx >= 0 && (
              <div className="sp-row sp-row--between">
                <Button disabled={lessonIdx === 0} onClick={() => openLesson(playableLessons[lessonIdx - 1])}>
                  Previous
                </Button>
                <span className="sp-muted">{lessonIdx + 1} of {playableLessons.length}</span>
                <Button
                  disabled={lessonIdx === playableLessons.length - 1}
                  onClick={() => openLesson(playableLessons[lessonIdx + 1])}
                >
                  Next
                </Button>
              </div>
            )}
          </div>
        )}

        {!isInteractiveCourse && (
          <>
            {playableLessons.length > 0 && (
              <ul className="sf-lessons">
                {playableLessons.map((member, idx) => {
                  const kind = mediaKind(member.content_type);
                  const Icon = kind === "pdf" ? FileText : kind === "audio" ? Headphones : Play;
                  const title = cleanMediaFileName(member.path, `Lesson ${idx + 1}`);
                  return (
                    <li key={member.path}>
                      <Button
                        aria-label={`Play ${title}`}
                        aria-pressed={member.path === activePath}
                        onClick={() => openLesson(member)}
                      >
                        <span><Icon size={18} aria-hidden="true" /></span>
                        {title}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
            {loadingMembers && <p role="status">Opening the lessons</p>}
            {!loadingMembers && !error && playableLessons.length === 0 && !nextCursor && <p>No lessons to play here yet.</p>}
            {nextCursor && (
              <Button className="jn-pill" onClick={() => void loadMembers(activeCourse.library_id, nextCursor)}>
                Show more lessons
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
