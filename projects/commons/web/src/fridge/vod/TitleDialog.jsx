import React, { useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { ArrowUpRight, Play, X } from 'lucide-react';
import { episodeRows, titleMeta } from './catalog.js';
import EpisodeList from './EpisodeList.jsx';
import PosterArt from './PosterArt.jsx';
import { driveUrl } from './screening.js';

function Editions({ title, onPlay }) {
  return (
    <section className="fridge-editions" aria-label="Available editions">
      <h3>Available editions</h3>
      <ul>
        {title.editions.map(({ key, entry, item, label, size }) => (
          <li key={key}>
            {entry.member ? (
              <button type="button" className="fridge-episode" data-ready="true" onClick={() => onPlay(item, entry)}>
                <span className="fridge-episode__title">{['Play in Fridge', label, size].filter(Boolean).join(' · ')}</span>
                <span className="fridge-episode__action"><Play fill="currentColor" aria-hidden="true" /></span>
              </button>
            ) : (
              <a className="fridge-episode" href={driveUrl(entry.id)} target="_blank" rel="noopener noreferrer" title={entry.raw}>
                <span className="fridge-episode__title">{label}</span>
                <span className="fridge-episode__action"><span>Open in Google Drive</span> <ArrowUpRight aria-hidden="true" /></span>
              </a>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function TitleDialog({ title, artwork, onPlay, onClose }) {
  const isMovie = title.type === 'movie';
  const playRow = useMemo(() => {
    if (isMovie || !title.playable) return null;
    return episodeRows(title.series, title.title).rows.find((row) => row.entry === title.playable.entry);
  }, [title, isMovie]);
  const { url } = artwork.poster(title.posterPath);
  const files = isMovie && title.editions.length > 1 ? `${title.editions.length} editions` : '';
  const facts = [title.year, isMovie ? files : titleMeta(title)].filter(Boolean).join(' · ');
  const playLabel = isMovie ? 'Play in Fridge'
    : playRow?.number ? `Play Episode ${playRow.number} in Fridge` : 'Play in Fridge';
  const description = title.synopsis || (isMovie ? 'A film from your Google Drive.' : 'From your Google Drive.');

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogBackdrop className="fridge-title__scrim" />
      <DialogContent className="fridge-vod-surface fridge-title">
        <div className="fridge-title__head">
          <div className="fridge-title__wash" aria-hidden="true">{url && <img src={url} alt="" />}</div>
          <div className="fridge-title__poster"><PosterArt title={title} artwork={artwork} /></div>
          <div className="fridge-title__info">
            <DialogTitle>{title.title}</DialogTitle>
            {title.altTitle && <p className="fridge-title__alt">{title.altTitle}</p>}
            {facts && <p className="fridge-title__facts">{facts}</p>}
            {title.genres.length > 0 && (
              <ul className="fridge-title__genres" aria-label="Genres">
                {title.genres.map((genre) => <li key={genre}>{genre}</li>)}
              </ul>
            )}
            <DialogDescription>{description}</DialogDescription>
            <div className="fridge-title__actions">
              {title.playable ? (
                <Button type="button" className="fridge-pill fridge-hero__play" onClick={() => onPlay(title.playable.item, title.playable.entry)}>
                  <Play fill="currentColor" aria-hidden="true" />
                  {playLabel}
                </Button>
              ) : isMovie && (
                <a className="fridge-pill fridge-hero__play" href={driveUrl(title.editions[0].entry.id)} target="_blank" rel="noopener noreferrer">
                  Watch in Google Drive
                  <ArrowUpRight aria-hidden="true" />
                </a>
              )}
            </div>
          </div>
          <DialogClose variant="ghost" className="fridge-pill fridge-pill--icon fridge-glass fridge-title__close" aria-label={`Close ${title.title}`}>
            <X aria-hidden="true" />
          </DialogClose>
        </div>
        <div className="fridge-title__body">
          {isMovie ? <Editions title={title} onPlay={onPlay} /> : <EpisodeList show={title} onPlay={(entry) => onPlay(title.item, entry)} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
