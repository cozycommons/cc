import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ArrowUpDown, Shuffle, X } from 'lucide-react';
import { GENRE_FILTERS, TITLE_SORTS, sortTitles } from './catalog.js';
import PosterCard from './PosterCard.jsx';
import { collectionStats, decadesOf, matchesDecade, pickSurprise } from './vodDiscovery.js';
import { watchlistKeyForTitle } from './vodWatchlist.js';

const PAGE = 120;

function formatStats(stats) {
  if (!stats) return '';
  if (typeof stats === 'string') return stats;
  if (typeof stats.summary === 'string') return stats.summary;
  if (typeof stats.label === 'string') return stats.label;
  const count = stats.count ?? stats.total;
  const playable = stats.playableCount ?? stats.playable;
  const years = stats.yearRange
    || (stats.minYear && stats.maxYear
      ? (stats.minYear === stats.maxYear ? String(stats.minYear) : `${stats.minYear}–${stats.maxYear}`)
      : stats.minYear || stats.maxYear || '');
  const genres = Array.isArray(stats.topGenres) ? stats.topGenres.slice(0, 2).join(', ') : '';
  return [
    Number.isFinite(count) && `${count.toLocaleString()} ${count === 1 ? 'title' : 'titles'}`,
    Number.isFinite(playable) && playable > 0 && `${playable.toLocaleString()} play in Fridge`,
    years,
    genres,
  ].filter(Boolean).join(' · ');
}

export default function BrowseTitles({
  heading,
  titles,
  rail,
  onClearRail,
  artwork,
  onOpen,
  keepRef,
  watchlistSet,
  onToggleWatchlist,
  onSurprise,
}) {
  const [playableOnly, setPlayableOnly] = useState(false);
  const [watchlistOnly, setWatchlistOnly] = useState(false);
  const [genre, setGenre] = useState('all');
  const [decade, setDecade] = useState('all');
  const [sort, setSort] = useState('featured');
  const [limit, setLimit] = useState(PAGE);
  const headingRef = useRef(null);
  const pool = rail ? rail.titles : titles;

  useEffect(() => { if (rail) headingRef.current?.focus({ preventScroll: true }); }, [rail]);

  const hasPlayableToggle = useMemo(() => {
    const found = pool.filter((title) => Boolean(title.playable)).length;
    return found > 0 && found < pool.length;
  }, [pool]);

  const hasWatchlistToggle = useMemo(
    () => Boolean(watchlistSet?.size) && pool.some((title) => watchlistSet.has(watchlistKeyForTitle(title))),
    [pool, watchlistSet],
  );

  const genres = useMemo(() => GENRE_FILTERS.filter((entry) => {
    if (entry.id === 'fridge') return false;
    const found = pool.filter(entry.test).length;
    return found > 0 && found < pool.length;
  }), [pool]);

  const decadeOptions = useMemo(() => (decadesOf(pool) || []).map((entry) => (
    typeof entry === 'string'
      ? { id: entry, label: entry }
      : { id: String(entry.id ?? entry.value), label: entry.label ?? String(entry.id ?? entry.value) }
  )), [pool]);
  const hasAllDecade = decadeOptions.some((entry) => entry.id === 'all');
  const realDecadeCount = hasAllDecade ? decadeOptions.length - 1 : decadeOptions.length;
  const selectDecades = useMemo(
    () => (hasAllDecade ? decadeOptions : [{ id: 'all', label: 'All decades' }, ...decadeOptions]),
    [hasAllDecade, decadeOptions],
  );
  const activeDecade = selectDecades.find((entry) => entry.id === decade) ? decade : 'all';

  const sortEntries = useMemo(
    () => Object.entries(TITLE_SORTS).filter(([key]) => !(heading === 'Movies' && key === 'episodes')),
    [heading],
  );
  const activeSort = sortEntries.some(([key]) => key === sort) ? sort : 'featured';
  const activeGenre = genres.find(({ id }) => id === genre);

  const shown = useMemo(() => {
    let list = pool;
    if (playableOnly) list = list.filter((title) => Boolean(title.playable));
    if (watchlistOnly && watchlistSet) list = list.filter((title) => watchlistSet.has(watchlistKeyForTitle(title)));
    if (activeGenre) list = list.filter(activeGenre.test);
    if (activeDecade !== 'all') list = list.filter((title) => matchesDecade(title, activeDecade));
    return sortTitles(list, activeSort);
  }, [pool, playableOnly, watchlistOnly, watchlistSet, activeGenre, activeDecade, activeSort]);

  const bannerPosters = useMemo(() => {
    if (!rail) return [];
    return rail.titles
      .slice(0, 3)
      .map((title) => artwork?.poster?.(title.posterPath)?.url || '')
      .filter(Boolean);
  }, [rail, artwork]);

  const statsText = useMemo(
    () => (rail ? formatStats(collectionStats(rail.titles)) : ''),
    [rail],
  );

  const hasActiveFilters = playableOnly || watchlistOnly || Boolean(activeGenre) || activeDecade !== 'all';

  const resetFilters = () => {
    setPlayableOnly(false);
    setWatchlistOnly(false);
    setGenre('all');
    setDecade('all');
    setLimit(PAGE);
  };

  const handleSurprise = () => {
    if (shown.length === 0) return;
    if (onSurprise) {
      onSurprise(shown);
      return;
    }
    const picked = pickSurprise(shown);
    if (picked) onOpen(picked);
  };

  const showFilterChips = hasPlayableToggle || hasWatchlistToggle || genres.length > 0;
  const activeDecadeLabel = selectDecades.find((entry) => entry.id === activeDecade)?.label || 'All decades';
  const activeSortLabel = sortEntries.find(([key]) => key === activeSort)?.[1] || TITLE_SORTS.featured;

  return (
    <div className="fridge-browse">
      {rail ? (
        <section className="fridge-collection-banner" aria-label={rail.title}>
          {bannerPosters.length > 0 && (
            <div className="fridge-collection-banner__wash" aria-hidden="true">
              {bannerPosters.map((src, idx) => (
                <img key={`${src}-${idx}`} src={src} alt="" loading="eager" decoding="async" />
              ))}
            </div>
          )}
          <div className="fridge-collection-banner__body">
            <h3 ref={headingRef} tabIndex={-1}>{rail.title}</h3>
            {statsText && <p className="fridge-collection-banner__stats">{statsText}</p>}
            <div className="fridge-collection-banner__actions">
              <Button type="button" variant="ghost" className="fridge-pill fridge-glass" onClick={onClearRail}>
                All {heading.toLowerCase()} <X aria-hidden="true" />
              </Button>
              {shown.length > 0 && (
                <Button type="button" variant="ghost" className="fridge-pill fridge-glass" onClick={handleSurprise}>
                  <Shuffle aria-hidden="true" />
                  Surprise me
                </Button>
              )}
            </div>
          </div>
        </section>
      ) : null}
      <div className="fridge-browse__head">
        {!rail && <h3 ref={headingRef} tabIndex={-1}>{heading}</h3>}
        <span className="fridge-lane__count">{shown.length.toLocaleString()}</span>
        {!rail && shown.length > 0 && (
          <Button type="button" variant="ghost" className="fridge-pill" onClick={handleSurprise}>
            <Shuffle aria-hidden="true" />
            Surprise me
          </Button>
        )}
        <div className="fridge-browse__controls">
          {realDecadeCount > 1 && (
            <Select
              value={activeDecade}
              onValueChange={(value) => {
                setDecade(value);
                setLimit(PAGE);
              }}
            >
              <SelectTrigger className="fridge-pill fridge-decade" aria-label="Filter by decade">
                <SelectValue>{activeDecadeLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent className="fridge-vod-surface fridge-select-content">
                {selectDecades.map(({ id, label }) => (
                  <SelectItem key={id} value={id}>{label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Select value={activeSort} onValueChange={setSort}>
            <SelectTrigger className="fridge-pill fridge-sort" aria-label={`Sort ${heading.toLowerCase()}`}>
              <ArrowUpDown aria-hidden="true" />
              <SelectValue>{activeSortLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent className="fridge-vod-surface fridge-select-content">
              {sortEntries.map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </div>
      {showFilterChips && (
        <div className="fridge-chips" role="group" aria-label="Filters">
          {hasPlayableToggle && (
            <button
              type="button"
              className="fridge-chip"
              aria-pressed={playableOnly}
              onClick={() => {
                setPlayableOnly((current) => !current);
                setLimit(PAGE);
              }}
            >
              Play in Fridge
            </button>
          )}
          {hasWatchlistToggle && (
            <button
              type="button"
              className="fridge-chip"
              aria-pressed={watchlistOnly}
              onClick={() => {
                setWatchlistOnly((current) => !current);
                setLimit(PAGE);
              }}
            >
              My List
            </button>
          )}
          {genres.length > 0 && [{ id: 'all', label: 'All' }, ...genres].map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="fridge-chip"
              aria-pressed={activeGenre ? genre === id : id === 'all'}
              onClick={() => {
                setGenre(id);
                setLimit(PAGE);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {shown.length === 0 && pool.length > 0 ? (
        <div className="fridge-browse__empty" role="status">
          <p>No titles match these filters.</p>
          {hasActiveFilters && (
            <Button type="button" variant="ghost" className="fridge-pill" onClick={resetFilters}>
              Reset filters
            </Button>
          )}
        </div>
      ) : (
        <ul className="fridge-wall">
          {shown.slice(0, limit).map((title) => (
            <PosterCard
              key={title.slug}
              title={title}
              artwork={artwork}
              onOpen={onOpen}
              buttonRef={keepRef(title.slug)}
              inWatchlist={Boolean(watchlistSet?.has(watchlistKeyForTitle(title)))}
              onToggleWatchlist={onToggleWatchlist}
            />
          ))}
        </ul>
      )}
      {shown.length > limit && (
        <Button type="button" variant="ghost" className="fridge-pill fridge-more" onClick={() => setLimit(limit + PAGE)}>
          Show more ({(shown.length - limit).toLocaleString()} left)
        </Button>
      )}
    </div>
  );
}
