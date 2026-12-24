import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ArrowUpDown, X } from 'lucide-react';
import { GENRE_FILTERS, TITLE_SORTS, sortTitles } from './catalog.js';
import PosterCard from './PosterCard.jsx';

const PAGE = 120;

export default function BrowseTitles({ heading, titles, rail, onClearRail, artwork, onOpen, keepRef }) {
  const [genre, setGenre] = useState('all');
  const [sort, setSort] = useState('featured');
  const [limit, setLimit] = useState(PAGE);
  const headingRef = useRef(null);
  const pool = rail ? rail.titles : titles;

  useEffect(() => { if (rail) headingRef.current?.focus({ preventScroll: true }); }, [rail]);

  const genres = useMemo(() => GENRE_FILTERS.filter(({ test }) => {
    const found = pool.filter(test).length;
    return found > 0 && found < pool.length;
  }), [pool]);
  const active = genres.find(({ id }) => id === genre);
  const shown = useMemo(() => sortTitles(active ? pool.filter(active.test) : pool, sort), [pool, active, sort]);
  const choose = (id) => {
    setGenre(id);
    setLimit(PAGE);
  };

  return (
    <div className="fridge-browse">
      <div className="fridge-browse__head">
        <h3 ref={headingRef} tabIndex={-1}>{rail ? rail.title : heading}</h3>
        <span className="fridge-lane__count">{shown.length.toLocaleString()}</span>
        {rail && (
          <Button type="button" variant="ghost" className="fridge-pill" onClick={onClearRail}>
            All {heading.toLowerCase()} <X aria-hidden="true" />
          </Button>
        )}
        <Select value={sort} onValueChange={setSort}>
          <SelectTrigger className="fridge-pill fridge-sort" aria-label={`Sort ${heading.toLowerCase()}`}>
            <ArrowUpDown aria-hidden="true" />
            <SelectValue>{TITLE_SORTS[sort]}</SelectValue>
          </SelectTrigger>
          <SelectContent className="fridge-vod-surface fridge-select-content">
            {Object.entries(TITLE_SORTS).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {genres.length > 0 && (
        <div className="fridge-chips" role="group" aria-label="Genres">
          {[{ id: 'all', label: 'All' }, ...genres].map(({ id, label }) => (
            <button key={id} type="button" className="fridge-chip" aria-pressed={active ? genre === id : id === 'all'} onClick={() => choose(id)}>
              {label}
            </button>
          ))}
        </div>
      )}
      <ul className="fridge-wall">
        {shown.slice(0, limit).map((title) => (
          <PosterCard key={title.slug} title={title} artwork={artwork} onOpen={onOpen} buttonRef={keepRef(title.slug)} />
        ))}
      </ul>
      {shown.length > limit && (
        <Button type="button" variant="ghost" className="fridge-pill fridge-more" onClick={() => setLimit(limit + PAGE)}>
          Show more ({(shown.length - limit).toLocaleString()} left)
        </Button>
      )}
    </div>
  );
}
