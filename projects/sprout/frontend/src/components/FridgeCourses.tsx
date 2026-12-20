import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ExternalLink, Film, Globe, Snowflake } from "lucide-react";
import { fridgeApi, type FridgeLibraryItem, type FridgeMember, type FridgeTicket } from "../api";
import { isSafeFridgeBaseUrl, libraryTitle, safeFridgeMemberUrl } from "../fridgeData";
import { FridgeVideo } from "./FridgeVideo";

const READY_STATES = new Set(["filling", "hot"]);
const POLL_MS = 4000;
const MAX_POLLS = 30;
const MAX_MEDIA_RETRIES = 3;
const MAX_WARM_BATCH = 200;
const NO_CONTENT_ORIGIN_MSG =
  "Interactive HTML courses and games need an isolated content origin (files.cozycommons.dev / FRIDGE_CONTENT_ORIGIN) enabled on the server.";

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

function courseKindLabel(kind: FridgeLibraryItem["kind"]): string {
  if (kind === "site") return "Interactive site";
  if (kind === "game") return "Interactive game";
  return "Media";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function mediaKind(contentType: string): "video" | "audio" | "image" | "pdf" | "other" {
  const bare = (contentType || "").split(";", 1)[0].trim().toLowerCase();
  if (bare.startsWith("video/")) return "video";
  if (bare.startsWith("audio/")) return "audio";
  if (bare.startsWith("image/")) return "image";
  if (bare === "application/pdf") return "pdf";
  return "other";
}

function stateLabel(member: FridgeMember): string {
  switch (member.state) {
    case "hot":
      return "Hot";
    case "queued":
      return "Queued";
    case "filling": {
      if (member.size > 0 && member.bytes_ready && member.bytes_ready > 0) {
        const pct = Math.min(99, Math.floor((member.bytes_ready / member.size) * 100));
        return `Thawing (${pct}%)`;
      }
      return "Thawing";
    }
    default:
      return "Cold";
  }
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
  const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
  if (code === "cache_full") return "The VPS hot cache is full of pinned or thawing files. Unpin or evict an item in Fridge.";
  if (code === "too_large") return "This file exceeds the VPS cache single-item limit.";
  if (err instanceof Error && err.message) return err.message;
  return "Could not open this Fridge file.";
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
  const [warmingSite, setWarmingSite] = useState(false);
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
      throw new Error("Fridge returned an invalid playback ticket.");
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
      return k === "video" || k === "audio" || k === "pdf";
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
          setError("This file path cannot be opened safely.");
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
        setError("Thaw timed out. Make sure one of your machines running fridge serve is online.");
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
      setError("Could not play this Fridge file after retrying. Verify the file is thawed and try again.");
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
          setError("This file path cannot be opened safely.");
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

  const coldSiteMembers = useMemo(
    () => (isInteractiveCourse ? members.filter((m) => m.state === "cold") : []),
    [isInteractiveCourse, members],
  );

  const warmSiteFiles = useCallback(async () => {
    if (!activeCourse || coldSiteMembers.length === 0) return;
    setWarmingSite(true);
    setError(null);
    setSiteStatus(null);
    try {
      const batch = coldSiteMembers.slice(0, MAX_WARM_BATCH).map((m) => m.path);
      await fridgeApi.warm(activeCourse.library_id, batch);
      await refreshMembers();
      setSiteStatus(`Queued ${batch.length} course ${batch.length === 1 ? "file" : "files"} to thaw into the VPS hot cache.`);
    } catch (err) {
      setError(friendlyFridgeError(err));
    } finally {
      setWarmingSite(false);
    }
  }, [activeCourse, coldSiteMembers, refreshMembers]);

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
        setSiteStatus(NO_CONTENT_ORIGIN_MSG);
        return;
      }
      const entryUrl = safeFridgeMemberUrl(ticket.base_url, siteEntryPath);
      if (!entryUrl) {
        opened?.close();
        setError("This course entry path cannot be opened safely.");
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
    <section className="sp-card sp-stack" aria-labelledby="fridge-courses-heading">
      <div className="sp-row sp-row--between">
        <div>
          <p className="sp-eyebrow">COZY FRIDGE · ON-DEMAND BLOB CACHE</p>
          <h2 id="fridge-courses-heading">Your Fridge Courses ({items.length})</h2>
        </div>
        <span className="sp-pill sp-pill--ok">
          <Snowflake size={13} aria-hidden="true" />
          VPS Hot Cache
        </span>
      </div>

      <p className="sp-muted" style={{ margin: 0 }}>
        Stored encrypted in your Google Drive and thawed into the Commons VPS hot cache on demand by your online machines.
      </p>

      <div className="sp-grid-2">
        {items.map((course) => (
          <Button
            key={course.library_id}
            className="sp-stop"
            data-selected={course.library_id === activeCourse.library_id}
            aria-pressed={course.library_id === activeCourse.library_id}
            onClick={() => setSelectedId(course.library_id)}
          >
            <span className="sp-stop-num">
              {course.kind === "site" || course.kind === "game" ? (
                <Globe size={16} aria-hidden="true" />
              ) : (
                <Film size={16} aria-hidden="true" />
              )}
            </span>
            <div>
              <strong>{libraryTitle(course.label)}</strong>
              <div className="sp-muted" style={{ marginTop: 2 }}>
                {courseKindLabel(course.kind)} · {course.member_count} {course.member_count === 1 ? "file" : "files"} · {formatBytes(course.bytes)}
              </div>
            </div>
          </Button>
        ))}
      </div>

      {error && (
        <div className="sp-alert" role="alert">
          {error}
        </div>
      )}

      {isInteractiveCourse && (
        <div className="sp-phrase-row sp-stack" aria-label="Interactive course launch">
          <div className="sp-row sp-row--between">
            <div>
              <strong>{libraryTitle(activeCourse.label)}</strong>
              <div className="sp-muted" style={{ marginTop: 2 }}>
                Entry: {siteEntryPath || "index.html"} · opens on the isolated content origin without Commons cookies
              </div>
            </div>
            <div className="sp-row">
              {coldSiteMembers.length > 0 && (
                <Button disabled={warmingSite} onClick={() => void warmSiteFiles()}>
                  {warmingSite ? "Warming…" : `Warm files (${Math.min(coldSiteMembers.length, MAX_WARM_BATCH)})`}
                </Button>
              )}
              <Button
                className="sp-btn--primary"
                disabled={!siteEntryPath}
                onClick={() => void openInteractiveCourse()}
              >
                <ExternalLink size={14} aria-hidden="true" />
                Open interactive course
              </Button>
            </div>
          </div>
          {siteStatus && (
            <p role="status" className="sp-muted" style={{ margin: 0 }}>
              {siteStatus}
            </p>
          )}
        </div>
      )}

      {activeMember && (
        <div
          className={activeKind === "video" ? "sp-fridge-stage" : "sp-phrase-row sp-stack"}
          aria-label="Fridge lesson player"
        >
          <div className="sp-row sp-row--between">
            <strong>{activeMember.path}</strong>
            <span className={activeMember.state === "hot" ? "sp-pill sp-pill--ok" : "sp-pill"}>
              {stateLabel(activeMember)}
            </span>
          </div>

          {phase === "opening" && (
            <p role="status" className="sp-muted" style={{ margin: 0 }}>
              Requesting playback ticket…
            </p>
          )}
          {phase === "thawing" && (
            <p role="status" className="sp-muted" style={{ margin: 0 }}>
              Thawing from your freezer into the VPS hot cache: {stateLabel(activeMember)}. Checking every few seconds…
            </p>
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
                {subtitleSrc && (
                  <track
                    kind="subtitles"
                    src={subtitleSrc}
                    label="Subtitles"
                    default
                  />
                )}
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
            ) : activeKind === "pdf" ? (
              <iframe
                key={`${activeMember.path}#${attempt}`}
                className="sp-fridge-pdf"
                src={src}
                title={activeMember.path}
                data-testid="sprout-fridge-pdf"
              />
            ) : (
              <p style={{ margin: 0 }}>
                <a className="sp-back" href={src} target="_blank" rel="noreferrer">
                  Open {activeMember.path}
                </a>
              </p>
            )
          )}

          {playableLessons.length > 1 && lessonIdx >= 0 && (
            <div className="sp-row">
              <Button
                disabled={lessonIdx === 0}
                onClick={() => openLesson(playableLessons[lessonIdx - 1])}
              >
                Previous
              </Button>
              <span className="sp-muted">
                {lessonIdx + 1} of {playableLessons.length}
              </span>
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

      {loadingMembers ? (
        <p className="sp-muted" role="status" style={{ margin: 0 }}>
          Loading course files…
        </p>
      ) : (
        <div className="sp-stack">
          {members.map((member) => (
            <div key={member.path} className="sp-phrase-row sp-row sp-row--between">
              <div>
                <strong>{member.path}</strong>
                <div className="sp-muted" style={{ marginTop: 2 }}>
                  {formatBytes(member.size)} · {stateLabel(member)}
                </div>
              </div>
              <Button
                className={member.path === activePath ? "sp-btn--primary" : undefined}
                aria-label={`Play ${member.path}`}
                onClick={() => openLesson(member)}
              >
                {member.path === activePath ? "Playing" : "Open"}
              </Button>
            </div>
          ))}
          {nextCursor && (
            <div className="sp-row">
              <Button onClick={() => void loadMembers(activeCourse.library_id, nextCursor)}>
                Load more files
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
