import { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowUpRight, ChevronLeft, Play } from "lucide-react";
import { fridgeApi } from "../api";
import { Critter } from "../critters/Critter";
import { getFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { Poster } from "../journey/Rails";
import { loadScreening, type ScreeningEntry } from "../screening";
import { FridgeVideo } from "./FridgeVideo";
import "../journey/journey.css";
import "./shows.css";

const FRIDGE_URL = "https://cozycommons.dev/fridge";
const PAGE = 36;
const filters = { all: "All", ready: "Ready to play", Movie: "Movies", TV: "TV", Other: "Other" } as const;
type Filter = keyof typeof filters;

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

  if (failed) return <div className="sf-notice" role="alert">
    This video did not open. <Button className="jn-pill" onClick={() => { setFailed(false); setSrc(""); setAttempt(attempt + 1); }}>Try again</Button>
  </div>;
  return src ? <FridgeVideo src={src} testId="screening-player" onReady={() => undefined} onError={() => setFailed(true)} />
    : <p role="status">Opening the video</p>;
}

export function ScreeningLibrary({ libraryId, openId }: { libraryId: string; openId: string | null }) {
  const [items, setItems] = useState<ScreeningEntry[]>();
  const [failed, setFailed] = useState(false);
  const [selectedId, select] = useState(openId);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Filter>();
  const [limit, setLimit] = useState(PAGE);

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

  if (failed) {
    return (
      <section className="sf-shelf-empty">
        <span><Critter id="red-panda" mood="check" /></span>
        <h2>Your shows did not open</h2>
        <p role="alert">Check that the computer that keeps your Fridge is on, then try again.</p>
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

  const selected = items.find((item) => item.id === selectedId);
  if (selected?.file) {
    const more = items.filter((item) => item.file && item.group === selected.group && item !== selected).slice(0, 12);
    return (
      <section className="sh" aria-label="Now playing">
        <Button className="sh-back" onClick={() => select(null)}>
          <ChevronLeft size={20} aria-hidden="true" /> All shows
        </Button>
        <ScreeningPlayer key={selected.id} libraryId={libraryId} file={selected.file} />
        <div className="sh-head">
          <div>
            <h1>{selected.title}</h1>
            <p>{selected.group}</p>
          </div>
          <a className="jn-pill" href={driveLink(selected)} target="_blank" rel="noopener noreferrer">
            Open in Drive <ArrowUpRight size={16} aria-hidden="true" />
          </a>
        </div>
        {more.length > 0 && (
          <>
            <h2>More from {selected.group}</h2>
            <ShowGrid items={more} onPlay={select} />
          </>
        )}
      </section>
    );
  }

  const filter = picked ?? (items.some((item) => item.file) ? "ready" : "all");
  const words = search.trim().toLowerCase().split(/\s+/);
  const results = items.filter((item) => {
    if (filter === "ready" ? !item.file : filter !== "all" && item.kind !== filter) return false;
    const text = `${item.group} ${item.title}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  return (
    <section className="sh" aria-labelledby="shows-heading">
      <div className="sh-head">
        <div>
          <h1 id="shows-heading">Shows and movies</h1>
          <p>Everything here comes from your Cozy Fridge. Audio languages vary.</p>
        </div>
        <a className="jn-pill" href={FRIDGE_URL}>
          Open Cozy Fridge <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      </div>
      <input
        className="sh-search"
        type="search"
        placeholder="Find a show, movie or episode"
        aria-label="Search shows and movies"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setLimit(PAGE);
        }}
      />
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
      <ShowGrid items={results.slice(0, limit)} onPlay={select} />
      {results.length > limit && <Button className="jn-pill" onClick={() => setLimit(limit + PAGE)}>Show more</Button>}
    </section>
  );
}

function ShowGrid({ items, onPlay }: { items: ScreeningEntry[]; onPlay: (id: string) => void }) {
  return (
    <ul className="sh-grid">
      {items.map((item) => {
        const body = (
          <>
            <Poster title={item.title}>
              {!item.file && <span className="rl-tag">In Drive</span>}
              <span className="rl-play" aria-hidden="true">
                {item.file ? <Play size={18} fill="currentColor" /> : <ArrowUpRight size={18} />}
              </span>
            </Poster>
            <strong>{item.title}</strong>
            <span>{item.group}</span>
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
