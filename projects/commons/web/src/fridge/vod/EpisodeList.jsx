import React, { useDeferredValue, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ArrowUpRight, Check, Play, Search } from 'lucide-react';
import { episodeRows } from './catalog.js';
import { driveUrl } from './screening.js';
import { matchesWords, normalizeText, searchWords } from './vodSearch.js';

const PAGE = 24;
const MAX_PILLS = 5;

function Episode({ row, position, libraryId, resume, onPlay, onToggleWatched }) {
  const { entry, number, title, code, detail } = row;
  const done = Boolean(resume?.done);
  const progress = resume && !done && resume.d > 0 ? Math.min(100, Math.round((resume.t / resume.d) * 100)) : 0;
  const label = code ? `${title}, ${code}` : title;
  const text = (
    <>
      <span className="fridge-episode__number" aria-hidden="true">{String(number ?? position).padStart(2, '0')}</span>
      <span className="fridge-episode__title">
        <span>{title}</span>
        {progress > 0 && (
          <span className="fridge-episode__progress" aria-hidden="true">
            <span style={{ width: `${progress}%` }} />
          </span>
        )}
      </span>
    </>
  );
  return (
    <li className="fridge-episode-item" data-watched={done ? 'true' : undefined}>
      {entry.member ? (
        <>
          <button type="button" className="fridge-episode" data-ready="true" aria-label={`Play ${label} in Fridge`} onClick={() => onPlay(entry)}>
            {text}
            <span className="fridge-episode__action">
              {done && <Check className="fridge-episode__done" aria-hidden="true" />}
              {done ? 'Watched' : 'Play in Fridge'} <Play fill="currentColor" aria-hidden="true" />
            </span>
          </button>
          {libraryId && onToggleWatched && (
            <button
              type="button"
              className="fridge-episode__watched"
              aria-pressed={done}
              aria-label={done ? `Mark ${label} as unwatched` : `Mark ${label} as watched`}
              title={done ? 'Mark as unwatched' : 'Mark as watched'}
              onClick={() => onToggleWatched(libraryId, entry.member.path)}
            >
              <Check aria-hidden="true" />
            </button>
          )}
        </>
      ) : (
        <a className="fridge-episode" href={driveUrl(entry.id)} target="_blank" rel="noopener noreferrer" title={[code || detail, entry.raw].filter(Boolean).join(' · ')}>
          {text}
          <span className="fridge-episode__action"><span>Open in Drive</span> <ArrowUpRight aria-hidden="true" /></span>
        </a>
      )}
    </li>
  );
}

export default function EpisodeList({ show, libraryId, history, onPlay, onToggleWatched }) {
  const { rows, seasons } = useMemo(() => episodeRows(show.series, show.title), [show]);
  const [season, setSeason] = useState(() => {
    const ready = rows.find((row) => row.entry.member);
    return (ready || rows.find((row) => /^(?:S|Season )\d/i.test(row.season)) || rows[0]).season;
  });
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const deferredFilter = useDeferredValue(filter);
  const words = useMemo(() => searchWords(deferredFilter), [deferredFilter]);
  const unit = show.unit;
  const shown = useMemo(
    () => (words.length > 0
      ? rows.filter((row) => matchesWords(words, `${row.entry.text} ${normalizeText(`${row.title} ${row.code}`)}`))
      : rows.filter((row) => row.season === season)),
    [rows, season, words],
  );
  const pick = (name) => {
    setSeason(name);
    setFilter('');
    setLimit(PAGE);
  };
  const current = seasons.find(({ name }) => name === season);
  const libHistory = libraryId && history ? history[libraryId] : null;

  return (
    <section className="fridge-episodes" aria-label={unit === 'title' ? 'Titles' : 'Episodes'}>
      <div className="fridge-episodes__tools">
        <h3>{unit === 'title' ? 'Titles' : 'Episodes'}</h3>
        {seasons.length > 1 && seasons.length <= MAX_PILLS && (
          <div className="fridge-chips" role="group" aria-label="Seasons">
            {seasons.map(({ name, label }) => (
              <button key={name} type="button" className="fridge-chip" aria-pressed={words.length === 0 && season === name} onClick={() => pick(name)}>
                {label}
              </button>
            ))}
          </div>
        )}
        {seasons.length > MAX_PILLS && (
          <Select value={season} onValueChange={pick}>
            <SelectTrigger className="fridge-pill fridge-season" aria-label="Season">
              <SelectValue>{current?.label}</SelectValue>
            </SelectTrigger>
            <SelectContent className="fridge-vod-surface fridge-select-content">
              {seasons.map(({ name, label }) => <SelectItem key={name} value={name}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        {rows.length > 12 && (
          <div className="fridge-search fridge-episodes__filter">
            <Search className="fridge-search__icon" aria-hidden="true" />
            <Input
              type="search"
              className="fridge-search__input"
              aria-label={`Filter ${unit}s in ${show.title}`}
              placeholder={`Filter ${unit}s…`}
              autoComplete="off"
              maxLength={200}
              value={filter}
              onChange={(event) => { setFilter(event.target.value); setLimit(PAGE); }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || !filter) return;
                event.preventDefault();
                event.stopPropagation();
                setFilter('');
              }}
            />
          </div>
        )}
      </div>
      {words.length > 0 && (
        <p role="status" className="fridge-episodes__status">
          {shown.length > 0 ? `${shown.length.toLocaleString()} of ${rows.length.toLocaleString()} ${unit}s` : `No ${unit}s match “${deferredFilter.trim()}”.`}
        </p>
      )}
      <ol className="fridge-episodes__list">
        {shown.slice(0, limit).map((row, index) => (
          <Episode
            key={row.entry.id}
            row={words.length > 0 && row.code ? { ...row, title: `${row.code} · ${row.title}` } : row}
            position={index + 1}
            libraryId={libraryId}
            resume={row.entry.member && libHistory ? libHistory[row.entry.member.path] : null}
            onPlay={onPlay}
            onToggleWatched={onToggleWatched}
          />
        ))}
      </ol>
      {shown.length > limit && (
        <Button type="button" variant="ghost" className="fridge-pill fridge-more" onClick={() => setLimit(limit + PAGE)}>
          Show more ({(shown.length - limit).toLocaleString()} left)
        </Button>
      )}
    </section>
  );
}
