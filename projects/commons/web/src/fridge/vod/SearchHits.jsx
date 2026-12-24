import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ArrowUpRight, File, ListVideo, Play } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';

const PAGE = 12;
const ICONS = { chapter: ListVideo, video: Play, episode: Play, file: File };

export default function SearchHits({ title = 'Chapters, episodes and files', hits, onOpen }) {
  const [limit, setLimit] = useState(PAGE);
  if (hits.length === 0) return null;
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
                <span className="fridge-row__title">{hit.title}</span>
                <span className="fridge-row__sub">{hit.detail}</span>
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
}
