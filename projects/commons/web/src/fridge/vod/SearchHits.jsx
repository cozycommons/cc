import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ArrowUpRight, File, ListVideo, Play } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';
import { HighlightText } from './vodSearchHistory.js';

const PAGE = 12;
const ICONS = { chapter: ListVideo, video: Play, episode: Play, file: File };

const SearchHits = React.memo(function SearchHits({
  title = 'Chapters, episodes and files',
  hits,
  onOpen,
  highlightWords = null,
}) {
  const [limit, setLimit] = useState(PAGE);
  if (hits.length === 0) return null;
  const shouldHighlight = Boolean(highlightWords?.length > 0);
  return (
    <div className="fridge-group">
      <h3>{title}</h3>
      <ul className="fridge-rows">
        {hits.slice(0, limit).map((hit) => {
          const Icon = hit.href ? ArrowUpRight : ICONS[hit.kind];
          const text = (
            <>
              <span className="fridge-row__icon"><Icon aria-hidden="true" /></span>
              <span className="fridge-row__text">
                <span className="fridge-row__title">
                  {shouldHighlight ? <HighlightText text={hit.title} words={highlightWords} /> : hit.title}
                </span>
                <span className="fridge-row__sub">
                  {shouldHighlight ? <HighlightText text={hit.detail} words={highlightWords} /> : hit.detail}
                </span>
              </span>
              {hit.kind === 'chapter' && <span className="fridge-chapter__time">{formatTime(hit.time)}</span>}
            </>
          );
          return (
            <li key={hit.key}>
              {hit.href ? (
                <a className="fridge-row" href={hit.href} target="_blank" rel="noopener noreferrer">
                  {text}
                  <span className="cc-fridge-visually-hidden">Open in Drive</span>
                </a>
              ) : (
                <button type="button" className="fridge-row" onClick={() => onOpen(hit)}>{text}</button>
              )}
            </li>
          );
        })}
      </ul>
      {hits.length > limit && (
        <Button type="button" variant="ghost" className="fridge-pill fridge-more" onClick={() => setLimit(limit + PAGE)}>
          Show more ({(hits.length - limit).toLocaleString()} left)
        </Button>
      )}
    </div>
  );
});

export default SearchHits;
