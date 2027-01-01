import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowUpRight, ChevronLeft, Play } from "lucide-react";
import { fridgeApi } from "../api";
import { Critter } from "../critters/Critter";
import { getFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { ShowCover } from "../library/CourseCover";
import { cleanDisplayTitle, formatTimeClock, friendlyMediaError } from "../library/displayText";
import { LibrarySearchBar } from "../library/LibrarySearchBar";
import {
  loadAllPlaybackEntries,
  showMediaKey,
  type PlaybackEntry,
} from "../library/playbackStore";
import type { CourseModel, Lesson } from "../original/courses";
import { loadScreening, type ScreeningEntry } from "../screening";
import { EmptyShelf } from "./EmptyShelf";
import { FridgeVideo, type NextUpAction } from "./FridgeVideo";
import "../journey/journey.css";
import "../library/library.css";
import "./shows.css";

const FRIDGE_URL = "https://cozycommons.dev/fridge";
const PAGE = 36;
const filters = { all: "All", ready: "Ready to play", Movie: "Movies", TV: "TV", Other: "Other" } as const;
type Filter = keyof typeof filters;

function ScreeningPlayer({
  libraryId,
  showId,
  file,
  title,
  userId,
  nextUp,
}: {
  libraryId: string;
  showId: string;
  file: string;
  title: string;
  userId: string | null;
  nextUp: NextUpAction | null;
}) {
  const [src, setSrc] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [resumeSeekSec, setResumeSeekSec] = useState<number | undefined>(undefined);
  const lastTimeRef = useRef(0);

  useEffect(() => {
    let active = true;
    void fridgeApi.warm(libraryId, [file]).catch(() => undefined);
    void getFridgeTicket(libraryId, attempt > 0).then(
      (ticket) => {
        if (!active) return;
        const url = safeFridgeMemberUrl(ticket.base_url, file);
        if (url) {
          setSrc(url);
        } else {
          setError(friendlyMediaError(null, "video"));
        }
      },
      (err) => {
        if (active) setError(friendlyMediaError(err, "video"));
      },
    );
    return () => {
      active = false;
    };
  }, [libraryId, file, attempt]);

  const retry = useCallback((resumeAtSec?: number) => {
    const keepSec =
      typeof resumeAtSec === "number" && Number.isFinite(resumeAtSec) && resumeAtSec > 0
        ? resumeAtSec
        : lastTimeRef.current;
    setResumeSeekSec(keepSec > 0 ? keepSec : undefined);
    setError(null);
    setSrc("");
    setAttempt((n) => n + 1);
  }, []);

  if (error) {
    return (
      <div className="cl-alert-box" role="alert">
        <p>{error}</p>
        <Button className="cl-player-btn" onClick={() => retry()}>
          Try again
        </Button>
      </div>
    );
  }
  return src ? (
    <div className="sp-fridge-stage" aria-label="Show player">
      <FridgeVideo
        key={`${showId}#${attempt}`}
        src={src}
        testId="screening-player"
        title={title}
        userId={userId}
        mediaKey={showMediaKey(showId)}
        initialTimeSec={resumeSeekSec}
        nextUp={nextUp}
        onTimeChange={(seconds) => {
          lastTimeRef.current = seconds;
        }}
        onReady={() => undefined}
        onError={() => {
          if (lastTimeRef.current > 0) setResumeSeekSec(lastTimeRef.current);
          setError(friendlyMediaError(null, "video"));
        }}
        onRetry={retry}
      />
    </div>
  ) : (
    <p role="status">Opening the video</p>
  );
}

export interface ScreeningLibraryProps {
  libraryId: string;
  openId: string | null;
  userId?: string | null;
  courseModels?: readonly CourseModel[];
  catalogLibraryId?: string | null;
  completedLessons?: readonly string[];
  onOpenCourse?: (courseId: string) => void;
  onOpenLesson?: (lesson: Lesson) => void;
}

export function ScreeningLibrary({
  libraryId,
  openId,
  userId = null,
  courseModels = [],
  catalogLibraryId = null,
  completedLessons = [],
  onOpenCourse,
  onOpenLesson,
}: ScreeningLibraryProps) {
  const [items, setItems] = useState<ScreeningEntry[]>();
  const [failed, setFailed] = useState(false);
  const [selectedId, select] = useState(openId);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Filter>();
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => {
    select(openId);
  }, [openId]);

  useEffect(() => {
    if (failed) return;
    let active = true;
    loadScreening(libraryId).then(
      (entries) => {
        if (active) setItems(entries);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [libraryId, failed]);

  const playbackEntries = useMemo(
    () => loadAllPlaybackEntries(userId),
    [userId, selectedId],
  );

  if (failed) {
    return (
      <section className="sf-shelf-empty">
        <span><Critter id="red-panda" mood="check" /></span>
        <h2>Your shows did not open</h2>
        <p role="alert">{friendlyMediaError(null, "shows")}</p>
        <Button className="sf-btn" onClick={() => setFailed(false)}>Try again</Button>
      </section>
    );
  }
  if (!items) {
    return (
      <div className="sf-waiting" role="status">
        <span><Critter id="red-panda" /></span>
        <p>Opening your shows</p>
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <EmptyShelf title="No shows here yet">
        Movies and episodes you add to Cozy Fridge for Sprout show up here.
      </EmptyShelf>
    );
  }

  const selected = items.find((item) => item.id === selectedId);
  if (selected?.file) {
    const selectedTitle = cleanDisplayTitle(selected.title, "Show");
    const selectedGroup = cleanDisplayTitle(selected.group, "Collection");
    const groupPlayable = items.filter((item) => item.file && item.group === selected.group);
    const currentIndex = groupPlayable.findIndex((item) => item.id === selected.id);
    const nextEpisode = currentIndex >= 0 ? groupPlayable[currentIndex + 1] : undefined;
    const more = groupPlayable.filter((item) => item !== selected).slice(0, 12);

    return (
      <section className="sh" aria-label="Now playing">
        <Button className="sh-back" onClick={() => select(null)}>
          <ChevronLeft size={20} aria-hidden="true" /> All shows
        </Button>
        <ScreeningPlayer
          key={selected.id}
          libraryId={libraryId}
          showId={selected.id}
          file={selected.file}
          title={cleanDisplayTitle(selected.title, "Show")}
          userId={userId}
          nextUp={
            nextEpisode
              ? {
                  label: "Next episode",
                  title: cleanDisplayTitle(nextEpisode.title, "Next episode"),
                  onPlay: () => select(nextEpisode.id),
                }
              : null
          }
        />
        <div className="sh-head">
          <div style={{ minWidth: 0, flex: "1 1 200px" }}>
            <h1>{selectedTitle}</h1>
            <p>{selectedGroup}</p>
          </div>
          <a className="jn-pill" href={driveLink(selected)} target="_blank" rel="noopener noreferrer">
            Open in Drive <ArrowUpRight size={16} aria-hidden="true" />
          </a>
        </div>
        {more.length > 0 && (
          <>
            <h2>More from {selectedGroup}</h2>
            <ShowGrid items={more} playbackEntries={playbackEntries} onPlay={select} />
          </>
        )}
      </section>
    );
  }

  const continueShows = items
    .map((item) => ({ item, entry: playbackEntries[showMediaKey(item.id)] }))
    .filter(
      (row): row is { item: ScreeningEntry; entry: PlaybackEntry } =>
        Boolean(row.item.file && row.entry && row.entry.t >= 5),
    )
    .sort((a, b) => b.entry.at - a.entry.at)
    .slice(0, 6);

  const filter = picked ?? (items.some((item) => item.file) ? "ready" : "all");
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = items.filter((item) => {
    if (filter === "ready" ? !item.file : filter !== "all" && item.kind !== filter) return false;
    if (words.length === 0) return true;
    const text = `${cleanDisplayTitle(item.group, "")} ${cleanDisplayTitle(item.title, "")}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });

  return (
    <section className="sh" aria-labelledby="shows-heading">
      <div className="sh-head">
        <div style={{ minWidth: 0, flex: "1 1 220px" }}>
          <h1 id="shows-heading">Shows and movies</h1>
          <p>Everything here comes from your Cozy Fridge. Audio languages vary.</p>
        </div>
        <a className="jn-pill" href={FRIDGE_URL}>
          Open Cozy Fridge <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      </div>

      <LibrarySearchBar
        query={search}
        onQueryChange={(value) => {
          setSearch(value);
          setLimit(PAGE);
        }}
        models={courseModels}
        catalogLibraryId={catalogLibraryId}
        userId={userId}
        completedLessons={completedLessons}
        placeholder="Find a show, movie or course"
        ariaLabel="Search shows, movies and courses"
        onSelectCourse={onOpenCourse}
        onSelectLesson={onOpenLesson}
        hideShowHits
      />

      {!search.trim() && continueShows.length > 0 && (
        <section className="cl-continue" aria-labelledby="cl-continue-shows">
          <div className="cl-continue-head">
            <h2 id="cl-continue-shows">Continue</h2>
          </div>
          <ShowGrid
            items={continueShows.map(({ item }) => item)}
            playbackEntries={playbackEntries}
            onPlay={select}
          />
        </section>
      )}

      <div className="sh-filters" role="group" aria-label="Kind">
        {(Object.keys(filters) as Filter[]).map((key) => (
          <Button
            key={key}
            className="jn-pill"
            aria-pressed={filter === key}
            onClick={() => {
              setPicked(key);
              setLimit(PAGE);
            }}
          >
            {filters[key]}
          </Button>
        ))}
      </div>
      <p className="sh-count" role="status">
        {results.length.toLocaleString()} {results.length === 1 ? "title" : "titles"}
      </p>
      {results.length === 0 ? (
        <div className="cl-empty-filter" role="status">
          <p>No shows match that filter.</p>
          <Button
            className="cl-filter-pill"
            onClick={() => {
              setSearch("");
              setPicked("all");
              setLimit(PAGE);
            }}
          >
            Show all
          </Button>
        </div>
      ) : (
        <ShowGrid items={results.slice(0, limit)} playbackEntries={playbackEntries} onPlay={select} />
      )}
      {results.length > limit && (
        <Button className="jn-pill" onClick={() => setLimit(limit + PAGE)}>
          Show more
        </Button>
      )}
    </section>
  );
}

function ShowGrid({
  items,
  playbackEntries,
  onPlay,
}: {
  items: ScreeningEntry[];
  playbackEntries: Record<string, PlaybackEntry>;
  onPlay: (id: string) => void;
}) {
  return (
    <ul className="sh-grid">
      {items.map((item) => {
        const title = cleanDisplayTitle(item.title, "Show");
        const group = cleanDisplayTitle(item.group, "Collection");
        const saved = item.file ? playbackEntries[showMediaKey(item.id)] : undefined;
        const progress =
          saved?.d && saved.d > 0 ? Math.min(99, Math.round((saved.t / saved.d) * 100)) : undefined;
        const tag = !item.file
          ? "In Drive"
          : saved && saved.t >= 5
            ? `Resume ${formatTimeClock(saved.t)}`
            : undefined;
        const body = (
          <>
            <ShowCover title={title} kind={item.kind} seed={item.id} tag={tag} progress={progress}>
              <span className="rl-play" aria-hidden="true">
                {item.file ? <Play size={18} fill="currentColor" /> : <ArrowUpRight size={18} />}
              </span>
            </ShowCover>
            <strong>{title}</strong>
            <span>{group}</span>
          </>
        );
        return (
          <li key={item.id} data-shape="tall">
            {item.file ? (
              <Button className="rl-card" onClick={() => onPlay(item.id)}>{body}</Button>
            ) : (
              <a className="rl-card" href={driveLink(item)} target="_blank" rel="noopener noreferrer">{body}</a>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function driveLink(item: ScreeningEntry) {
  return `https://drive.google.com/file/d/${item.id}/view`;
}
