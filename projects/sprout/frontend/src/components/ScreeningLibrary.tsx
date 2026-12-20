import React, { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Film, Play } from "lucide-react";
import { fridgeApi } from "../api";
import { fetchFridgeJson, getFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { FridgeVideo } from "./FridgeVideo";

export const screeningLabel = "sprout-movies-tv";
const filters = ["All", "In Sprout", "Movie", "TV", "Other"] as const;
type Filter = (typeof filters)[number];
type Entry = { id: string; title: string; group: string; kind: "Movie" | "TV" | "Other"; file?: string };

function validEntry(value: unknown): value is Entry {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<Entry>;
  return typeof row.id === "string" && /^[\w-]{10,150}$/.test(row.id)
    && typeof row.title === "string" && typeof row.group === "string"
    && (row.kind === "Movie" || row.kind === "TV" || row.kind === "Other")
    && (row.file === undefined || (typeof row.file === "string" && /^[\w-]+\.mp4$/i.test(row.file)));
}

function ScreeningPlayer({ libraryId, file }: { libraryId: string; file: string }) {
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void fridgeApi.warm(libraryId, [file]).catch(() => undefined);
    void getFridgeTicket(libraryId, attempt > 0).then((ticket) => {
      if (!active) return;
      const url = safeFridgeMemberUrl(ticket.base_url, file);
      if (url) setSrc(url);
      else setFailed(true);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [libraryId, file, attempt]);

  if (failed) return <div className="sp-alert" role="alert">
    Video unavailable. <Button onClick={() => { setFailed(false); setSrc(""); setAttempt(attempt + 1); }}>Retry</Button>
  </div>;
  return src ? <FridgeVideo src={src} testId="screening-player" onReady={() => undefined} onError={() => setFailed(true)} />
    : <p role="status">Opening video…</p>;
}

export function ScreeningLibrary({ libraryId }: { libraryId: string }) {
  const [items, setItems] = useState<Entry[]>();
  const [failed, setFailed] = useState(false);
  const [selected, select] = useState<Entry>();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("All");
  const [limit, setLimit] = useState(30);

  useEffect(() => {
    if (failed) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchFridgeJson<unknown>(libraryId, "screening.json", { signal }).then(({ data }) => {
      if (signal.aborted) return;
      if (Array.isArray(data) && data.every(validEntry)) setItems(data);
      else setFailed(true);
    }, () => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [libraryId, failed]);

  if (failed) return <div role="alert" className="sp-alert">Couldn’t open your movie library. <Button onClick={() => setFailed(false)}>Retry</Button></div>;
  if (!items) return <p role="status">Loading movies and TV…</p>;
  const words = search.trim().toLowerCase().split(/\s+/);
  const results = items.filter((item) => {
    if (filter === "In Sprout" ? !item.file : filter !== "All" && item.kind !== filter) return false;
    const text = (item.group + " " + item.title).toLowerCase();
    return words.every((word) => text.includes(word));
  });
  return (
    <section className="sp-card sp-stack" aria-label="Movies and TV" style={{ overflowWrap: "anywhere", minWidth: 0 }}>
      <p className="sp-eyebrow">Private library · Cozy Fridge</p>
      {selected?.file ? (
        <>
          <Button onClick={() => select(undefined)}>‹ Back to results</Button>
          <h2>{selected.title}</h2>
          <ScreeningPlayer libraryId={libraryId} file={selected.file} />
          <a href={driveLink(selected)} target="_blank" rel="noopener noreferrer">Open original in Drive ↗</a>
        </>
      ) : (
        <>
          <h2>Movies &amp; TV</h2>
          <input className="sp-input" type="search" placeholder="Find a show, movie or episode" aria-label="Search movies and TV"
            value={search} onChange={(event) => { setSearch(event.target.value); setLimit(30); }} />
          <div className="sp-row" style={{ flexWrap: "wrap" }}>
            {filters.map((name) => <Button key={name} aria-pressed={filter === name}
              className={filter === name ? "sp-btn--primary" : "sp-btn--sm"}
              onClick={() => { setFilter(name); setLimit(30); }}>{name === "Movie" ? "Movies" : name}</Button>)}
          </div>
          <p className="sp-muted" role="status">{results.length.toLocaleString()} results · Drive links open separately. Audio languages vary.</p>
          {results.slice(0, limit).map((item) => {
            const body = <>
              <span className="sp-stop-num">{item.file ? <Play size={16} /> : <Film size={16} />}</span>
              <span style={{ minWidth: 0 }}><strong>{item.title}</strong>
                <span className="sp-muted" style={{ display: "block" }}>{item.file ? "Play in Sprout" : "Google Drive ↗"} · {item.group}</span>
              </span>
            </>;
            return item.file ? <Button key={item.id} className="sp-stop" onClick={() => select(item)}>{body}</Button>
              : <a key={item.id} className="sp-stop" href={driveLink(item)} target="_blank" rel="noopener noreferrer">{body}</a>;
          })}
          {results.length > limit && <Button onClick={() => setLimit(limit + 30)}>Show more</Button>}
        </>
      )}
    </section>
  );
}

function driveLink(item: Entry) {
  return "https://drive.google.com/file/d/" + item.id + "/view";
}
