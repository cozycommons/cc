import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Search, X } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';
import { normalizeText } from './vodSearch.js';

const FILTER_THRESHOLD = 10;

const ChapterList = React.memo(function ChapterList({ chapters, activeIndex, isReachable, onSelect }) {
  const scrollRef = useRef(null);
  const pausedUntil = useRef(0);
  const activeRef = useRef(null);
  const [query, setQuery] = useState('');

  const showFilter = chapters.length >= FILTER_THRESHOLD;

  useEffect(() => {
    if (!showFilter && query) setQuery('');
  }, [showFilter, query]);

  useEffect(() => {
    if (activeIndex < 0 || !scrollRef.current || !activeRef.current) return;
    if (Date.now() < pausedUntil.current) return;
    const container = scrollRef.current;
    const item = activeRef.current;
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < container.scrollTop) {
      container.scrollTop = Math.max(0, top - 8);
    } else if (bottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = bottom - container.clientHeight + 8;
    }
  }, [activeIndex]);

  const entries = useMemo(() => {
    const indexed = chapters.map((chapter, index) => ({ chapter, index }));
    const needle = showFilter ? normalizeText(query).trim() : '';
    if (!needle) return indexed;
    return indexed.filter(({ chapter }) => (
      normalizeText(`${chapter.title} ${chapter.artist || ''}`).includes(needle)
    ));
  }, [chapters, showFilter, query]);

  return (
    <div
      ref={scrollRef}
      className="fridge-rail__scroll"
      onScroll={() => { pausedUntil.current = Date.now() + 5000; }}
    >
      {showFilter && (
        <div className="fridge-rail__filter">
          <Search className="fridge-rail__filter-icon" aria-hidden="true" />
          <Input
            type="search"
            className="fridge-rail__filter-input"
            aria-label="Filter chapters"
            placeholder="Filter chapters…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
          />
          {query && (
            <Button
              type="button"
              variant="ghost"
              className="fridge-pill fridge-pill--ghost fridge-pill--icon fridge-rail__filter-clear"
              aria-label="Clear chapter filter"
              onClick={() => setQuery('')}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>
      )}

      {entries.length === 0 ? (
        <p className="fridge-rail__empty">No matching chapters.</p>
      ) : (
        <ol className="fridge-rail__list">
          {entries.map(({ chapter, index }) => {
            const active = index === activeIndex;
            const reachable = isReachable ? isReachable(chapter.time) : true;
            return (
              <li key={`${chapter.time}:${chapter.title}`}>
                <button
                  ref={active ? activeRef : null}
                  type="button"
                  className="fridge-chapter-btn"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelect(chapter)}
                >
                  <span className="fridge-chapter__time">{formatTime(chapter.time)}</span>
                  <span className="fridge-chapter__text">
                    <span className="fridge-rail__title">{chapter.title}</span>
                    {chapter.artist && <span className="fridge-rail__sub">{chapter.artist}</span>}
                    {!reachable && <span className="fridge-rail__sub">Not thawed yet</span>}
                  </span>
                  {active && <span className="fridge-now" aria-hidden="true"><i /><i /><i /></span>}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
});

export default ChapterList;
