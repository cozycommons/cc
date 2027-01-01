import React, { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { ArrowUpRight, Check, CheckCircle2, Play, Plus, RotateCcw, Shuffle, Volume2, VolumeX, X } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';
import { episodeRows, titleMeta } from './catalog.js';
import EpisodeList from './EpisodeList.jsx';
import LivePreviewVideo from './LivePreviewVideo.jsx';
import PosterArt from './PosterArt.jsx';
import PosterCard from './PosterCard.jsx';
import { driveUrl } from './screening.js';
import { relatedTitles } from './vodDiscovery.js';
import { getResume } from './vodResume.js';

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

export default function TitleDialog({
  title,
  artwork,
  onPlay,
  onClose,
  allTitles = [],
  history = {},
  inWatchlist = false,
  onToggleWatchlist,
  onToggleWatched,
  onResetProgress,
  onSelectTitle,
  isSurprise = false,
  onRollSurprise,
  livePreviewEnabled = false,
  ticket = null,
}) {
  const [previewMuted, setPreviewMuted] = useState(true);
  const [previewReady, setPreviewReady] = useState(false);
  const isMovie = title.type === 'movie';
  const playRow = useMemo(() => {
    if (isMovie || !title.playable) return null;
    return episodeRows(title.series, title.title).rows.find((row) => row.entry === title.playable.entry);
  }, [title, isMovie]);

  const playableLibId = title.playable?.item?.library_id || null;
  const playablePath = title.playable?.entry?.member?.path || null;
  const previewIsHot = title.playable?.entry?.member?.state === 'hot';

  useEffect(() => {
    setPreviewReady(false);
    setPreviewMuted(true);
  }, [playableLibId, playablePath]);
  const resume = useMemo(() => {
    if (!playableLibId || !playablePath) return null;
    return history?.[playableLibId]?.[playablePath] || getResume(playableLibId, playablePath);
  }, [history, playableLibId, playablePath]);
  const hasUnfinishedResume = Boolean(resume && !resume.done && resume.t > 0);
  const isWatched = Boolean(resume?.done);

  const related = useMemo(
    () => (onSelectTitle && allTitles.length > 0 ? relatedTitles(title, allTitles, 8) : []),
    [title, allTitles, onSelectTitle],
  );

  const { url } = artwork.poster(title.posterPath);
  const files = isMovie && title.editions.length > 1 ? `${title.editions.length} editions` : '';
  const facts = [title.year, isMovie ? files : titleMeta(title)].filter(Boolean).join(' · ');
  const basePlayLabel = isMovie ? 'Play in Fridge'
    : playRow?.number ? `Play Episode ${playRow.number} in Fridge` : 'Play in Fridge';
  const playLabel = hasUnfinishedResume ? `Resume ${formatTime(resume.t)}` : basePlayLabel;
  const description = title.synopsis || (isMovie ? 'A film from your Google Drive.' : 'From your Google Drive.');

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogBackdrop className="fridge-title__scrim" />
      <DialogContent className="fridge-vod-surface fridge-title">
        <div className="fridge-title__head">
          <div className="fridge-title__wash" aria-hidden="true">
            {url && <img src={url} alt="" />}
            {previewIsHot && (
              <LivePreviewVideo
                active={Boolean(livePreviewEnabled)}
                isHot
                libraryId={playableLibId}
                memberPath={playablePath}
                ticket={ticket}
                startTime={hasUnfinishedResume ? resume.t : 0}
                dwellMs={750}
                muted={previewMuted}
                onReady={setPreviewReady}
                className="fridge-title__preview"
              />
            )}
          </div>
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
              {hasUnfinishedResume && onResetProgress && playableLibId && playablePath && (
                <Button
                  type="button"
                  variant="ghost"
                  className="fridge-pill fridge-glass"
                  onClick={() => onResetProgress(playableLibId, playablePath)}
                >
                  <RotateCcw aria-hidden="true" />
                  Reset progress
                </Button>
              )}
              {onToggleWatchlist && (
                <Button
                  type="button"
                  variant="ghost"
                  className="fridge-pill fridge-glass"
                  aria-pressed={Boolean(inWatchlist)}
                  aria-label={inWatchlist ? `Remove ${title.title} from My List` : `Add ${title.title} to My List`}
                  onClick={() => onToggleWatchlist(title)}
                >
                  {inWatchlist ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
                  {inWatchlist ? 'In My List' : 'My List'}
                </Button>
              )}
              {title.playable && onToggleWatched && playableLibId && playablePath && (
                <Button
                  type="button"
                  variant="ghost"
                  className="fridge-pill fridge-glass"
                  aria-pressed={isWatched}
                  aria-label={isWatched ? `Mark ${title.title} as unwatched` : `Mark ${title.title} as watched`}
                  onClick={() => onToggleWatched(playableLibId, playablePath)}
                >
                  <CheckCircle2 aria-hidden="true" />
                  {isWatched ? 'Watched' : 'Mark watched'}
                </Button>
              )}
              {isSurprise && onRollSurprise && (
                <Button
                  type="button"
                  variant="ghost"
                  className="fridge-pill fridge-glass"
                  onClick={onRollSurprise}
                >
                  <Shuffle aria-hidden="true" />
                  Pick another
                </Button>
              )}
            </div>
          </div>
          {livePreviewEnabled && previewIsHot && previewReady && (
            <button
              type="button"
              className="fridge-preview__mute fridge-title__mute"
              aria-pressed={!previewMuted}
              aria-label={previewMuted ? 'Unmute live preview' : 'Mute live preview'}
              title={previewMuted ? 'Unmute live preview' : 'Mute live preview'}
              onClick={() => setPreviewMuted((muted) => !muted)}
            >
              {previewMuted ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
            </button>
          )}
          <DialogClose variant="ghost" className="fridge-pill fridge-pill--icon fridge-glass fridge-title__close" aria-label={`Close ${title.title}`}>
            <X aria-hidden="true" />
          </DialogClose>
        </div>
        <div className="fridge-title__body">
          {isMovie ? (
            <Editions title={title} onPlay={onPlay} />
          ) : (
            <EpisodeList
              show={title}
              libraryId={title.item?.library_id}
              history={history}
              onPlay={(entry) => onPlay(title.item, entry)}
              onToggleWatched={onToggleWatched}
            />
          )}
          {related.length > 0 && (
            <section className="fridge-related" aria-label="More like this">
              <h3>More like this</h3>
              <ul className="fridge-related__grid">
                {related.map((candidate) => (
                  <PosterCard
                    key={candidate.slug}
                    title={candidate}
                    artwork={artwork}
                    onOpen={onSelectTitle}
                  />
                ))}
              </ul>
            </section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
