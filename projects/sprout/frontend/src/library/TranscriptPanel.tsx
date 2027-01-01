import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bookmark, Captions, FilePlus2, Search } from "lucide-react";
import { formatTimeClock } from "./displayText";
import { matchesLine, normalizeSearch, searchLine, type Transcript, type TranscriptCue } from "./transcript";

interface Props {
  track?: Transcript;
  status?: string;
  createTranscript?: ReactNode;
  extraOptions?: ReactNode;
  onRetry?: () => void;
  active: number;
  synced: boolean;
  saved: number[];
  onSelect: (index: number) => void;
  onImport: () => void;
  onRestore?: () => void;
  offset: number;
  shift: (seconds: number) => void;
}

const PAGE = 80;

export function TranscriptPanel({ track, status, createTranscript, extraOptions, onRetry, active, synced, saved, onSelect, onImport, onRestore, offset, shift }: Props) {
  const [query, setQuery] = useState("");
  const [onlySaved, setOnlySaved] = useState(false);
  const [follow, setFollow] = useState(true);
  const [page, setPage] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => track?.cues.map((cue, index) => ({ cue, index, haystack: searchLine(cue) })) ?? [], [track]);
  const savedCount = useMemo(() => {
    const times = new Set(rows.map(({ cue }) => cue.start));
    return saved.filter((t) => times.has(t)).length;
  }, [rows, saved]);
  const results = useMemo(() => {
    const phrase = normalizeSearch(query);
    return rows.filter(({ cue, haystack }) =>
      (!onlySaved || saved.includes(cue.start)) && matchesLine(haystack, phrase));
  }, [rows, onlySaved, saved, query]);
  const following = follow && !query && !onlySaved;
  const pageStart = Math.min(page, Math.max(0, Math.ceil(results.length / PAGE) - 1)) * PAGE;
  useEffect(() => {
    if (!following || active < 0) return;
    setPage(Math.floor(active / PAGE));
    const box = list.current;
    const row = box?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!box || !row) return;
    // Only scroll the transcript. On a phone part of it can be below the navigation bar.
    function reveal() {
      if (!box || !row) return;
      const reserve = window.innerWidth <= 920 ? 88 : 12;
      const visible = window.innerHeight - Math.max(0, box.getBoundingClientRect().top) - reserve;
      const height = Math.max(row.offsetHeight, Math.min(visible, box.clientHeight));
      const top = row.offsetTop;
      if (top < box.scrollTop || top + row.offsetHeight > box.scrollTop + height) {
        box.scrollTop = Math.max(0, top - Math.min(height / 3, (height - row.offsetHeight) / 2));
      }
    }
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(box);
    observer.observe(row);
    return () => observer.disconnect();
  }, [active, following, pageStart]);
  const previousPage = useRef(false);
  useEffect(() => {
    if (previousPage.current && list.current) list.current.scrollTop = list.current.scrollHeight;
    previousPage.current = false;
  }, [pageStart]);
  const goToPage = (value: number) => {
    previousPage.current = value < pageStart / PAGE;
    setFollow(false);
    setPage(value);
    if (list.current) list.current.scrollTop = 0;
  };
  const reset = () => {
    setOnlySaved(false);
    setQuery("");
    setFollow(true);
    setPage(Math.max(0, Math.floor(active / PAGE)));
  };
  return (
    <aside className="tr-panel" aria-label="Transcript">
      <div className="tr-heading">
        <h2>Transcript</h2>
        {track && <button type="button" className="tr-action" aria-label="Show saved lines" aria-pressed={onlySaved}
          onClick={() => { setOnlySaved(!onlySaved); setPage(0); }}>
          <Bookmark size={16} fill={onlySaved ? "currentColor" : "none"} /> Saved{savedCount > 0 && " · " + savedCount}
        </button>}
      </div>
      {track ? (
        <>
          <label className="tr-search">
            <Search size={16} aria-hidden="true" />
            <input type="search" value={query} placeholder="Find a line" aria-label="Find a line"
              onChange={(e) => { setQuery(e.target.value); setPage(0); if (list.current) list.current.scrollTop = 0; }} />
          </label>
          <div className="tr-summary">
            <span role="status">{results.length.toLocaleString()} {results.length === 1 ? "line" : "lines"} · {track.source}</span>
            {!following && <button type="button" className="tr-link" onClick={reset}>{synced ? "Follow video" : "All lines"}</button>}
          </div>
          {track.machine && <p className="tr-hint">Automatic draft. Words and timing may be off.</p>}
          <div className="tr-lines" ref={list} onWheel={() => setFollow(false)} onTouchMove={() => setFollow(false)}
            onKeyDown={(event) => { if (["PageUp", "PageDown", "Tab"].includes(event.key)) setFollow(false); }}>
            {pageStart > 0 && <button type="button" className="tr-pager" onClick={() => goToPage(pageStart / PAGE - 1)}>Earlier lines</button>}
            {results.slice(pageStart, pageStart + PAGE).map(({ cue, index }) => (
              <button type="button" className="tr-line" key={index} aria-current={index === active ? "true" : undefined}
                onClick={() => { onSelect(index); if (!query && !onlySaved) setFollow(true); }}>
                <span className="tr-time">{formatTimeClock(cue.start + offset)}
                  {saved.includes(cue.start) && <Bookmark aria-label="Saved" size={12} fill="currentColor" />}</span>
                <LineCopy cue={cue} />
              </button>
            ))}
            {results.length === 0 && (
              <p className="tr-empty">{onlySaved && !query ? "Save a line to hear it again here." : "No matching lines."}
                {" "}<button type="button" className="tr-link" onClick={reset}>Show all</button>
              </p>
            )}
            {pageStart + PAGE < results.length &&
              <button type="button" className="tr-pager" onClick={() => goToPage(pageStart / PAGE + 1)}>Later lines</button>}
          </div>
          <details className="tr-settings">
            <summary>Subtitle options{offset ? " · " + offset + "s" : ""}</summary>
            <div>
              {extraOptions}
              <button type="button" className="tr-action" onClick={onImport}>Replace subtitles</button>
              {onRestore && <button type="button" className="tr-action" onClick={onRestore}>Restore original</button>}
              {synced && <>
                <button type="button" className="tr-action" onClick={() => shift(offset - 0.5)}>Earlier 0.5s</button>
                <button type="button" className="tr-action" onClick={() => shift(offset + 0.5)}>Later 0.5s</button>
                {offset !== 0 && <button type="button" className="tr-link" onClick={() => shift(0)}>Reset timing</button>}
              </>}
            </div>
          </details>
        </>
      ) : (
        <div className="tr-add">
          <Captions size={28} aria-hidden="true" />
          <strong>{status ?? "No transcript yet"}</strong>
          {onRetry && <button type="button" className="tr-link" onClick={onRetry}>Retry transcript</button>}
          {createTranscript}
          <p>Choose or drop an SRT or VTT file. It’s available here for this session only.</p>
          <button type="button" className="tr-action" onClick={onImport}><FilePlus2 size={16} /> Add subtitles</button>
        </div>
      )}
    </aside>
  );
}

export function LineCopy({ cue }: { cue: TranscriptCue }) {
  return <span className="tr-copy">
    {cue.reading && <strong>{cue.reading}</strong>}
    <span>{cue.text}</span>
    {cue.english && <small>{cue.english}</small>}
  </span>;
}
