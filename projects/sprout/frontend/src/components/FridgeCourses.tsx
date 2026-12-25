import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowUpRight, FileText, Headphones, Play } from "lucide-react";
import { fridgeApi, type FridgeLibraryItem, type FridgeMember, type FridgeTicket } from "../api";
import { isSafeFridgeBaseUrl, libraryTitle, safeFridgeMemberUrl } from "../fridgeData";
import { FridgeVideo } from "./FridgeVideo";
import "../journey/journey.css";

const READY_STATES = new Set(["filling", "hot"]);
const POLL_MS = 4000;
const MAX_POLLS = 30;
const MAX_MEDIA_RETRIES = 3;
const SLOW_FILE = "This is taking too long. Check that the computer that keeps your Fridge is on, then try again.";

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

const HIDDEN_NAME_RE = /^[0-9a-f]{8,}$/i;

function lessonName(path: string): string {
  const file = path.split("/").at(-1) ?? path;
  const name = file.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim();
  return name.charAt(0).toUpperCase() + name.slice(1);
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

function friendlyFridgeError(err: unknown): string {
  const code = err && typeof err === "object" && "code" in err ? err.code : "";
  if (code === "cache_full") return "Your Fridge is busy with other videos right now. Try again in a few minutes.";
  if (code === "too_large") return "This video is too big to play here.";
  return "This did not open. Try again in a moment.";
}

interface FridgeCoursesProps {
  items: FridgeLibraryItem[];
}

export function FridgeCourses({ items }: FridgeCoursesProps) {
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
  const ticketsRef = useRef<Map<string, FridgeTicket>>(new Map());
  const pollsRef = useRef(0);
  const mediaErrorsRef = useRef(0);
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
      throw new Error("Fridge returned an unusable ticket");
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
      setError(friendlyFridgeError(err));
    } finally {
      if (!cursor) setLoadingMembers(false);
    }
  }, []);

  useEffect(() => {
    if (!activeCourse) return;
    pollsRef.current = 0;
    mediaErrorsRef.current = 0;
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
    () => members.filter((m) => {
      const k = mediaKind(m.content_type);
      return (k === "video" || k === "audio" || k === "pdf") && !HIDDEN_NAME_RE.test(lessonName(m.path).replaceAll(" ", ""));
    }),
    [members],
  );

  const activeMember = activePath ? members.find((m) => m.path === activePath) ?? null : null;
  const activeSubtitle = activeMember && mediaKind(activeMember.content_type) === "video"
    ? matchingSubtitle(members, activeMember.path)
    : undefined;

  const openLesson = useCallback((member: FridgeMember) => {
    pollsRef.current = 0;
    mediaErrorsRef.current = 0;
    setAttempt(0);
    setError(null);
    setSrc("");
    setSubtitleSrc(null);
    setActivePath(member.path);
    setPhase("opening");
  }, []);

  useEffect(() => {
    if (phase !== "opening" || !activeCourse || !activeMember) return;
    let cancelled = false;
    (async () => {
      try {
        const toWarm = [activeMember, activeSubtitle]
          .filter((member): member is FridgeMember => member?.state === "cold")
          .map((member) => member.path);
        const [ticket] = await Promise.all([
          getTicket(activeCourse.library_id),
          toWarm.length > 0 ? fridgeApi.warm(activeCourse.library_id, toWarm) : null,
        ]);
        if (cancelled) return;
        const mediaUrl = safeFridgeMemberUrl(ticket.base_url, activeMember.path);
        if (!mediaUrl) {
          setPhase("failed");
          setError("This lesson cannot be opened.");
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
          setError(friendlyFridgeError(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [phase, activeCourse, activeMember, activeSubtitle, getTicket, refreshMembers]);

  useEffect(() => {
    if (phase !== "thawing") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      pollsRef.current += 1;
      if (pollsRef.current > MAX_POLLS) {
        setPhase("failed");
        setError(SLOW_FILE);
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
      setPhase("playing");
    }
  }, [phase, activeMember]);

  const handleMediaError = useCallback(() => {
    if (!activeCourse || !activeMember) return;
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
          setError("This lesson cannot be opened.");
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
        setError(friendlyFridgeError(err));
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
      setError(friendlyFridgeError(err));
    }
  }, [activeCourse, siteEntryPath, getTicket, members, refreshMembers]);

  if (!activeCourse) return null;

  const lessonIdx = activeMember ? playableLessons.findIndex((m) => m.path === activeMember.path) : -1;
  const activeKind = activeMember ? mediaKind(activeMember.content_type) : "other";

  return (
    <section className="sf-more" aria-labelledby="more-courses">
      <h2 id="more-courses">More of your courses</h2>
      {items.length > 1 && (
        <div className="sf-more-picks">
          {items.map((course) => (
            <Button
              key={course.library_id}
              className="jn-pill"
              aria-pressed={course.library_id === activeCourse.library_id}
              onClick={() => setSelectedId(course.library_id)}
            >
              {libraryTitle(course.label)}
            </Button>
          ))}
        </div>
      )}

      {error && <p className="sf-notice" role="alert">{error}</p>}

      <div className="sf-more-card">
        <header>
          <h3>{libraryTitle(activeCourse.label)}</h3>
          {isInteractiveCourse && (
            <Button className="sf-btn" disabled={!siteEntryPath} onClick={() => void openInteractiveCourse()}>
              Open course <ArrowUpRight size={18} aria-hidden="true" />
            </Button>
          )}
        </header>
        {siteStatus && <p role="status">{siteStatus}</p>}

        {activeMember && (
          <div className={activeKind === "video" ? "sp-fridge-stage" : "sp-stack"} aria-label="Lesson player">
            <strong>{lessonName(activeMember.path)}</strong>
            {phase === "opening" && <p role="status">Opening the lesson</p>}
            {phase === "thawing" && (
              <p role="status">Getting this lesson out of the Fridge. It starts by itself.</p>
            )}
            {phase === "playing" && src && (
              activeKind === "video" ? (
                <FridgeVideo
                  key={`${activeMember.path}#${attempt}`}
                  src={src}
                  testId="sprout-fridge-video"
                  onReady={() => void refreshMembers()}
                  onError={handleMediaError}
                >
                  {subtitleSrc && <track kind="subtitles" src={subtitleSrc} label="Subtitles" default />}
                </FridgeVideo>
              ) : activeKind === "audio" ? (
                <audio
                  key={`${activeMember.path}#${attempt}`}
                  className="sp-fridge-audio"
                  src={src}
                  controls
                  crossOrigin="anonymous"
                  preload="metadata"
                  onError={handleMediaError}
                  data-testid="sprout-fridge-audio"
                />
              ) : (
                <iframe
                  key={`${activeMember.path}#${attempt}`}
                  className="sp-fridge-pdf"
                  src={src}
                  title={lessonName(activeMember.path)}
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
                {playableLessons.map((member) => {
                  const kind = mediaKind(member.content_type);
                  const Icon = kind === "pdf" ? FileText : kind === "audio" ? Headphones : Play;
                  return (
                    <li key={member.path}>
                      <Button
                        aria-label={`Play ${lessonName(member.path)}`}
                        aria-pressed={member.path === activePath}
                        onClick={() => openLesson(member)}
                      >
                        <span><Icon size={18} aria-hidden="true" /></span>
                        {lessonName(member.path)}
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
