import React from 'react';
import { Bookmark } from 'lucide-react';
import { titleMeta } from './catalog.js';
import PosterArt from './PosterArt.jsx';
import { HighlightText } from './vodSearchHistory.js';

const PosterCard = React.memo(function PosterCard({
  title,
  artwork,
  posterUrl,
  onOpen,
  buttonRef,
  inWatchlist = false,
  onToggleWatchlist,
  highlightWords = null,
}) {
  const meta = titleMeta(title);
  const effectiveArtwork = posterUrl !== undefined && (posterUrl || !artwork)
    ? { poster: () => ({ url: posterUrl || '', pending: false }), refresh: artwork?.refresh || (() => {}) }
    : artwork;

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
          <PosterArt title={title} artwork={effectiveArtwork} />
          {title.playable && <span className="fridge-poster__badge" aria-hidden="true">Fridge</span>}
        </span>
        <span className="fridge-poster__title" title={title.title}>
          {highlightWords?.length > 0 ? <HighlightText text={title.title} words={highlightWords} /> : title.title}
        </span>
        <span className="fridge-poster__meta">
          {highlightWords?.length > 0 ? <HighlightText text={meta} words={highlightWords} /> : meta}
        </span>
      </button>
      {onToggleWatchlist && (
        <button
          type="button"
          className="fridge-poster__save"
          data-saved={inWatchlist ? 'true' : 'false'}
          aria-pressed={inWatchlist}
          aria-label={inWatchlist ? `Remove ${title.title} from My List` : `Add ${title.title} to My List`}
          title={inWatchlist ? 'Remove from My List' : 'Add to My List'}
          onClick={() => onToggleWatchlist(title)}
        >
          <Bookmark aria-hidden="true" fill={inWatchlist ? 'currentColor' : 'none'} />
        </button>
      )}
    </li>
  );
});

export default PosterCard;
