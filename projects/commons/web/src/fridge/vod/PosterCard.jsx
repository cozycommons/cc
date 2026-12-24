import React from 'react';
import { titleMeta } from './catalog.js';
import PosterArt from './PosterArt.jsx';

export default function PosterCard({ title, artwork, onOpen, buttonRef }) {
  const meta = titleMeta(title);
  return (
    <li className="fridge-poster">
      <button
        ref={buttonRef}
        type="button"
        className="fridge-poster__button"
        aria-label={`Open ${title.title}, ${meta}${title.playable ? ', plays in Fridge' : ''}`}
        onClick={() => onOpen(title)}
      >
        <span className="fridge-poster__art">
          <PosterArt title={title} artwork={artwork} />
          {title.playable && <span className="fridge-poster__badge" aria-hidden="true">Fridge</span>}
        </span>
        <span className="fridge-poster__title" title={title.title}>{title.title}</span>
        <span className="fridge-poster__meta">{meta}</span>
      </button>
    </li>
  );
}
