import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowUpRight, Bookmark, Captions, ChevronLeft, ChevronRight, Play } from "lucide-react";
import { fridgeApi } from "../api";
import { Critter } from "../critters/Critter";
import { fetchFridgeJson, getFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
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
import type { NextUpAction } from "./FridgeVideo";
import { ScreeningPlayer } from "./ScreeningPlayer";
import { savedTimes, savedTitles } from "../library/savedLines";
import { MAX_PACK_BYTES, parseTranscriptPack, matchesLine, matchesQuery, normalizeSearch, parseTranscript, searchLine, type TranscriptPack, type Transcript, type TranscriptCue } from "../library/transcript";
import "../journey/journey.css";
import "../journey/rails.css";
import "../library/library.css";
import "./shows.css";

const FRIDGE_URL = "https://cozycommons.dev/fridge";
const PAGE = 36;
const filters = { all: "All", ready: "Ready to play", captions: "With transcripts", saved: "Saved lines", Movie: "Movies", TV: "TV", Other: "Other" } as const;
type Filter = keyof typeof filters;

type PackEntry = Pick<TranscriptPack, "glossary" | "credit"> & {
  track: Transcript;
  poster?: string;
};

function HostedPlayer({ libraryId, item, userId, nextUp, initialTime, imported, onImport, track, remember, pack }: {
  pack?: PackEntry;
  libraryId: string;
  item: ScreeningEntry;
  userId: string | null;
  nextUp: NextUpAction | null;
  initialTime?: number;
  imported?: Transcript;
  track?: Transcript;
  remember: (id: string, value: Transcript) => void;
  onImport: (track?: Transcript) => void;
}) {
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [trackError, setTrackError] = useState(false);
  const [trackAttempt, setTrackAttempt] = useState(0);
  const { file, transcript } = item;

  useEffect(() => {
    if (!file) return;
    let active = true;
    void fridgeApi.warm(libraryId, [file]).catch(() => undefined);
    void getFridgeTicket(libraryId, attempt > 0).then((ticket) => {
      if (!active) return;
      const url = safeFridgeMemberUrl(ticket.base_url, file);
      if (url) setSrc(url);
      else setError(friendlyMediaError(null, "video"));
    }, (err) => {
      if (active) setError(friendlyMediaError(err, "video"));
    });
    return () => { active = false; };
  }, [libraryId, file, attempt]);

  useEffect(() => {
    if (!transcript || track) return;
    const controller = new AbortController();
    void fetchFridgeJson<unknown>(libraryId, transcript, { signal: controller.signal, maxMs: 12000 })
      .then(({ data }) => {
        if (!controller.signal.aborted) remember(item.id, parseTranscript(data));
      })
      .catch(() => { if (!controller.signal.aborted) setTrackError(true); });
    return () => controller.abort();
  }, [libraryId, transcript, trackAttempt, item.id, track, remember]);

  return (
    <ScreeningPlayer
      id={item.id} title={cleanDisplayTitle(item.title, "Show")} driveId={item.id} userId={userId}
      src={src} nextUp={nextUp} loading={!!file && !src} error={error} initialTime={initialTime}
      onRetry={() => { setError(undefined); setSrc(undefined); setAttempt((n) => n + 1); }}
      glossary={pack?.glossary} poster={pack?.poster}
      extraOptions={pack?.credit ? <small>{pack.credit}</small> : undefined}
      initialTrack={imported && pack ? pack.track : track} imported={imported ?? pack?.track} onImport={onImport}
      retryTranscript={trackError ? () => { setTrackError(false); setTrackAttempt((n) => n + 1); } : undefined}
      trackStatus={trackError ? "Transcript unavailable" : transcript ? "Opening transcript…" : undefined}
    />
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

export function ScreeningLibrary(props: ScreeningLibraryProps) {
  return <ScreeningSession key={JSON.stringify([props.libraryId, props.userId])} {...props} />;
}

function ScreeningSession({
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
  const [selectedId, setSelectedId] = useState(openId);
  const [initialTime, setInitialTime] = useState<number>();
  // Keep single-file overrides separate so restoring a pack never requires importing it again.
  const [overrides, setOverrides] = useState(new Map<string, Transcript>());
  const [packs, setPacks] = useState(new Map<string, PackEntry>());
  const { imports, posters } = useMemo(() => {
    const imports = new Map<string, Transcript>();
    const posters = new Map<string, string>();
    for (const [id, entry] of packs) {
      imports.set(id, entry.track);
      if (entry.poster) posters.set(id, entry.poster);
    }
    for (const [id, track] of overrides) imports.set(id, track);
    return { imports, posters };
  }, [overrides, packs]);
  // Search only tracks the viewer opened or imported. Never download a whole private collection on page load.
  const [opened, setOpened] = useState(new Map<string, Transcript>());
  const remember = useCallback((id: string, track: Transcript) => {
    setOpened((prior) => new Map(prior).set(id, track));
  }, []);
  const dialogue = useMemo(() => {
    const index = new Map<string, string[]>();
    for (const [id, track] of new Map([...opened, ...imports])) index.set(id, track.cues.map(searchLine));
    return index;
  }, [opened, imports]);
  const [packMessage, setPackMessage] = useState("");
  const [readingPack, setReadingPack] = useState(false);
  const choosePack = useRef<HTMLInputElement>(null);
  async function importPack(file: File) {
    if (!items || readingPack) return;
    if (file.size > MAX_PACK_BYTES) {
      setPackMessage("Choose a transcript pack of 16 MB or less.");
      return;
    }
    setReadingPack(true);
    try {
      const loaded = parseTranscriptPack(await file.text(), new Set(items.map((item) => item.id)));
      const { tracks } = loaded;
      if (!tracks.size) {
        setPackMessage("No matching titles in this library. Your current transcripts are unchanged.");
        return;
      }
      setPacks((previous) => {
        const next = new Map(previous);
        for (const [id, track] of tracks) {
          next.set(id, { track, poster: loaded.posters.get(id), glossary: loaded.glossary, credit: loaded.credit });
        }
        return next;
      });
      setOverrides((previous) => {
        const next = new Map(previous);
        for (const id of tracks.keys()) next.delete(id);
        return next;
      });
      setPackMessage(tracks.size.toLocaleString() + (tracks.size === 1 ? " transcript added" : " transcripts added") + " for this session.");
    } catch {
      setPackMessage("Choose a Sprout transcript pack. For SRT or VTT, open one video first.");
    } finally {
      setReadingPack(false);
    }
  }
  const [series, setSeries] = useState<string>();
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Filter>("all");
  const [limit, setLimit] = useState(PAGE);
  const resultsTop = useRef(0);
  const beforeSeries = useRef({ top: 0, limit: PAGE });
  const scrollTo = useRef<number | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);

  // The player, episode list and grid share one route. Capture scroll before the shorter
  // page replaces the grid, and restore it only after the original results are mounted.
  useLayoutEffect(() => {
    const top = scrollTo.current;
    if (top === undefined) return;
    scrollTo.current = undefined;
    if (top === 0) heading.current?.focus({ preventScroll: true });
    if (window.scrollY !== top) window.scrollTo({ top, behavior: "instant" });
  }, [selectedId, series]);

  function select(id: string | null, at?: number) {
    if (!selectedId && id) resultsTop.current = window.scrollY;
    scrollTo.current = id ? 0 : resultsTop.current;
    setInitialTime(at);
    setSelectedId(id);
  }

  function browseSeries(name?: string) {
    if (name) beforeSeries.current = { top: window.scrollY, limit };
    scrollTo.current = name ? 0 : beforeSeries.current.top;
    setLimit(name ? PAGE : beforeSeries.current.limit);
    setSeries(name);
  }

  useEffect(() => {
    setInitialTime(undefined);
    setSelectedId(openId);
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
  if (selected) {
    const group = items.filter((item) => item.group === selected.group);
    const groupPlayable = group.filter((item) => item.file);
    const currentIndex = groupPlayable.indexOf(selected);
    const nextEpisode = currentIndex >= 0 ? groupPlayable[currentIndex + 1] : undefined;
    const more = group.filter((item) => item !== selected)
      .sort((a, b) => Number(!!b.file) - Number(!!a.file)).slice(0, 6);
    return (
      <section className="sh sh-watching" aria-label="Now playing">
        <div className="sh-watch-head">
          <Button className="sh-back" onClick={() => select(null)}>
            <ChevronLeft size={20} aria-hidden="true" /> {series ? "Episodes" : "All shows"}
          </Button>
          <div>
            <h1 className="sh-playing-title" ref={heading} tabIndex={-1}>{cleanDisplayTitle(selected.title, "Show")}</h1>
            <span>{cleanDisplayTitle(selected.group, "Collection")}</span>
          </div>
        </div>
        <HostedPlayer key={selected.id + "#" + String(initialTime)} track={opened.get(selected.id)} remember={remember} libraryId={libraryId} item={selected} userId={userId}
          initialTime={initialTime} imported={overrides.get(selected.id)} pack={packs.get(selected.id)}
          onImport={(track) => {
            if (track) setOverrides((old) => new Map(old).set(selected.id, track));
            else if (overrides.has(selected.id)) {
              setOverrides((old) => {
                const next = new Map(old);
                next.delete(selected.id);
                return next;
              });
            } else {
              setPacks((old) => {
                const next = new Map(old);
                next.delete(selected.id);
                return next;
              });
            }
          }}
          nextUp={nextEpisode ? {
            label: "Next episode",
            title: cleanDisplayTitle(nextEpisode.title, "Next episode"),
            onPlay: () => select(nextEpisode.id, 0),
          } : null}
        />
        {more.length > 0 && <>
          <div className="sh-head">
            <h2>More from {cleanDisplayTitle(selected.group, "this collection")}</h2>
            {group.length > 7 && <Button className="jn-pill" onClick={() => {
              select(null);
              beforeSeries.current = { top: 0, limit: PAGE };
              scrollTo.current = 0;
              setSeries(selected.group);
              setPicked("all");
              setSearch("");
              setLimit(PAGE);
            }}>View all {group.length}</Button>}
          </div>
          <ShowGrid posters={posters} imports={imports} items={more} playbackEntries={playbackEntries} onPlay={select} />
        </>}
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

  const filter = picked;
  const saved = savedTitles(userId);
  const savedSet = new Set(saved);
  const words = normalizeSearch(search).split(" ").filter(Boolean);
  const filtered = items.filter((item) => {
    if (series && item.group !== series) return false;
    if (filter === "ready") return !!item.file;
    if (filter === "saved") return savedSet.has(item.id);
    if (filter === "captions") return !!item.transcript || imports.has(item.id);
    return filter === "all" || item.kind === filter;
  });
  const results = filtered.filter((item) => !words.length || matchesQuery(
    normalizeSearch(cleanDisplayTitle(item.group, "") + " " + cleanDisplayTitle(item.title, "")), words,
  ));
  const phrase = words.join(" ");
  const savedLines = filter === "saved" ? filtered.flatMap((item) => {
    const track = imports.get(item.id) ?? opened.get(item.id);
    const times = savedTimes(item.id, userId);
    const dict = new Map(track?.cues.map((cue) => [cue.start, cue]));
    return times.flatMap((at) => {
      const cue = dict.get(at);
      if (phrase && !results.includes(item) && (!cue || !matchesLine(searchLine(cue), phrase))) return [];
      return [{ item, at, cue }];
    });
  }) : [];
  const moments = words.length && filter !== "saved" ? filtered.flatMap((item) => {
    const index = dialogue.get(item.id)?.findIndex((text) => matchesLine(text, phrase)) ?? -1;
    const cue = (imports.get(item.id) ?? opened.get(item.id))?.cues[index];
    return cue ? [{ item, cue }] : [];
  }) : [];
  // Surface whole shows in a mixed library instead of filling page one with one long season.
  if (series) results.sort((a, b) => Number(!!b.file) - Number(!!a.file));
  const grouped = !series && !words.length && filter !== "ready";
  const counts = new Map<string, number>();
  const available = new Map<string, number>();
  const covers = new Map<string, string>();
  const cards = results.filter((item) => {
    if (!grouped || item.kind !== "TV") return true;
    const count = counts.get(item.group) ?? 0;
    counts.set(item.group, count + 1);
    const poster = posters.get(item.id);
    if (poster && !covers.has(item.group)) covers.set(item.group, poster);
    if (item.file) available.set(item.group, (available.get(item.group) ?? 0) + 1);
    return count === 0;
  });
  const ready = items.filter((entry) => entry.file);
  const continuing = new Set(continueShows.map(({ item }) => item.id));
  const playNow = ready.filter((item) => !continuing.has(item.id));
  const showHighlights = !words.length && !series && filter === "all";
  const reset = () => { setSeries(undefined); setSearch(""); setPicked("all"); setLimit(PAGE); };

  return (
    <section className="sh" aria-labelledby="shows-heading">
      <div className="sh-head">
        <div style={{ minWidth: 0, flex: "1 1 220px" }}>
          {series && <Button className="sh-back" onClick={() => browseSeries()}><ChevronLeft size={18} /> All shows</Button>}
          <h1 id="shows-heading" ref={heading} tabIndex={-1}>{series ? cleanDisplayTitle(series, "Episodes") : "Shows and movies"}</h1>
          <p>{series ? "Choose an episode" : ready.length.toLocaleString() + " ready to play · " + items.length.toLocaleString() + " in your library"}</p>
        </div>
        <input hidden type="file" accept=".json" ref={choosePack} aria-label="Choose transcript pack"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void importPack(file);
          }} />
        <Button className="jn-pill sh-add" disabled={readingPack} onClick={() => choosePack.current?.click()}>
          <Captions size={17} /> {readingPack ? "Reading…" : "Add transcripts"}
        </Button>
      </div>

      {packMessage && <p className="sh-count" role="status">{packMessage}</p>}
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
        placeholder={packs.size ? "Search titles or phrases" : dialogue.size ? "Find a title, course or line you’ve opened" : "Find a show, movie or course"}
        ariaLabel="Search shows, movies and courses"
        onSelectCourse={onOpenCourse}
        onSelectLesson={onOpenLesson}
        hideShowHits
      />

      {showHighlights && continueShows.length > 0 && (
        <section className="cl-continue" aria-labelledby="cl-continue-shows">
          <div className="cl-continue-head">
            <h2 id="cl-continue-shows">Continue</h2>
          </div>
          <ShowGrid
            posters={posters} imports={imports}
            items={continueShows.map(({ item }) => item)}
            playbackEntries={playbackEntries}
            onPlay={select}
          />
        </section>
      )}

      {showHighlights && playNow.length > 0 && ready.length < items.length && (
        <section className="sh-highlight" aria-label="Play now">
          <h2>Play now</h2>
          <ShowGrid posters={posters} imports={imports} items={playNow.slice(0, 6)} playbackEntries={playbackEntries} onPlay={select} />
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
      {filter === "saved" ? (
        <div className="sh-moments" aria-label="Saved lines">
          {savedLines.length === 0 && <p role="status">{phrase ? "No saved lines match this search." : "Save a line while watching to replay it here."}</p>}
          {savedLines.slice(0, limit).map(({ item, at, cue }) =>
            <Moment key={item.id + ":" + at} item={item} cue={cue} at={at} saved
              poster={posters.get(item.id)} onPlay={select} />)}
          {savedLines.length > limit && <Button className="jn-pill" onClick={() => setLimit(limit + PAGE)}>More saved lines</Button>}
        </div>
      ) : <>
      {(results.length > 0 || !moments.length) && <p className="sh-count" role="status">
        {results.length.toLocaleString()} {results.length === 1 ? "title" : "titles"}
      </p>}
      {moments.length > 0 && <div className="sh-moments" aria-label="Matching lines">
        <h2>{packs.size ? "In transcripts" : "In opened transcripts"}</h2>
        {moments.slice(0, limit).map(({ item, cue }) =>
          <Moment key={item.id} item={item} cue={cue} at={cue.start}
            poster={posters.get(item.id)} onPlay={select} />)}
        {moments.length > limit && <Button className="jn-pill" onClick={() => setLimit(limit + PAGE)}>More matching lines</Button>}
      </div>}
      {results.length === 0 && !moments.length ? (
        <div className="cl-empty-filter" role="status">
          <p>No shows match that filter.</p>
          <Button
            className="cl-filter-pill"
            onClick={reset}
          >
            Show all
          </Button>
        </div>
      ) : (
        <ShowGrid posters={posters} items={cards.slice(0, limit)} playbackEntries={playbackEntries} onPlay={select}
          counts={counts} covers={covers} available={available} imports={imports} onSeries={browseSeries} />
      )}
      {cards.length > limit && (
        <Button className="jn-pill" onClick={() => setLimit(limit + PAGE)}>
          Show more
        </Button>
      )}
      </>}
      <a className="sh-fridge" href={FRIDGE_URL}>
        Open Cozy Fridge <ArrowUpRight size={16} aria-hidden="true" />
      </a>
    </section>
  );
}

function Moment({ item, cue, at, saved, poster, onPlay }: {
  item: ScreeningEntry;
  cue?: TranscriptCue;
  at: number;
  saved?: boolean;
  poster?: string;
  onPlay: (id: string, at: number) => void;
}) {
  const Icon = saved ? Bookmark : item.file ? Play : ArrowUpRight;
  return (
    <Button className="sh-moment" onClick={() => onPlay(item.id, at)}>
      <span className="sh-frame">
        {poster && <img src={poster} alt="" loading="lazy" />}
        <Icon size={18} aria-hidden="true" />
        <span>{formatTimeClock(at)}</span>
      </span>
      <span className="sh-quote">
        <small>{item.file ? "Play" : "Drive"} · {cleanDisplayTitle(item.group, "Collection")} · {cleanDisplayTitle(item.title, "Show")}</small>
        {cue?.reading && <strong>{cue.reading}</strong>}
        {cue && <span>{cue.text}</span>}
        {cue?.english && <small>{cue.english}</small>}
      </span>
    </Button>
  );
}

function ShowGrid({
  items,
  posters,
  covers,
  playbackEntries,
  onPlay,
  counts,
  available,
  imports,
  onSeries,
}: {
  posters?: Map<string, string>;
  covers?: Map<string, string>;
  counts?: Map<string, number>;
  available?: Map<string, number>;
  imports?: Map<string, Transcript>;
  onSeries?: (name: string) => void;
  items: ScreeningEntry[];
  playbackEntries: Record<string, PlaybackEntry>;
  onPlay: (id: string) => void;
}) {
  return (
    <ul className="sh-grid">
      {items.map((item) => {
        const count = item.kind === "TV" ? counts?.get(item.group) ?? 0 : 0;
        const collection = count > 1;
        const local = available?.get(item.group) ?? 0;
        const group = cleanDisplayTitle(item.group, "Collection");
        const poster = collection ? covers?.get(item.group) : posters?.get(item.id);
        const title = collection ? group : cleanDisplayTitle(item.title, "Show");
        const saved = item.file ? playbackEntries[showMediaKey(item.id)] : undefined;
        const progress =
          saved?.d && saved.d > 0 ? Math.min(99, Math.round((saved.t / saved.d) * 100)) : undefined;
        const tag = collection ? count + " episodes" : !item.file
          ? "In Drive"
          : saved && saved.t >= 5
            ? `Resume ${formatTimeClock(saved.t)}`
            : undefined;
        const body = (
          <>
            <ShowCover title={title} kind={item.kind} seed={item.id} tag={tag} progress={collection ? undefined : progress}>
              {poster && <img className="sh-still" src={poster} alt="" loading="lazy" />}
              <span className="rl-play" aria-hidden="true">
                {collection ? <ChevronRight size={18} /> : item.file ? <Play size={18} fill="currentColor" /> : <ArrowUpRight size={18} />}
              </span>
            </ShowCover>
            <strong>{title}</strong>
            <span>{collection ? local ? local + " ready to play" : "Browse in Drive" : group}{!collection && (item.transcript || imports?.has(item.id)) && " · Transcript"}</span>
          </>
        );
        return (
          <li key={item.id} data-shape="tall">
            <Button className="rl-card" onClick={() => collection ? onSeries?.(item.group) : onPlay(item.id)}>{body}</Button>
          </li>
        );
      })}
    </ul>
  );
}
