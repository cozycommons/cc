import React, { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Bookmark, Play, Share2 } from 'lucide-react';
import { formatBytes, formatTime } from '../fridgeContent.js';
import { formatRuntime, presentLibrary } from './present.js';
import { useVodMeta } from './useVodMeta.js';
import { useCapturedPoster } from './vodPosters.js';
import { libraryResumeSummary } from './vodResume.js';
import { chapterCount, stateBadge, videosOf } from './vodSearch.js';
import WideArt from './WideArt.jsx';

const KINDS = { media: 'Media', site: 'Site', game: 'Game' };

const VodCard = React.memo(function VodCard({
  item,
  knownMeta,
  details,
  artwork,
  isSelected,
  ticket,
  cacheItems,
  inWatchlist = false,
  onToggleWatchlist,
  onToggle,
  onShare,
  onMeta,
  buttonRef,
}) {
  const cardRef = useRef(null);
  const needsMeta = !knownMeta || Boolean(knownMeta.loading);
  const ownMeta = useVodMeta(item.library_id, needsMeta, ticket, cardRef);
  const meta = !needsMeta ? knownMeta : (ownMeta.loading && knownMeta ? knownMeta : ownMeta);
  const { manifest } = meta;
  const view = presentLibrary({ item, meta, details, artwork });
  const { title } = view;
  const resume = libraryResumeSummary(item.library_id);
  const badge = stateBadge(item, meta.members, cacheItems);
  const videoCount = videosOf(meta.members).length;
  const captured = useCapturedPoster(item.library_id);
  const wide = view.wide || (view.portrait ? '' : captured);

  useEffect(() => {
    if (needsMeta && !ownMeta.loading) onMeta?.(item.library_id, ownMeta);
  }, [needsMeta, item.library_id, ownMeta, onMeta]);

  const runtime = manifest?.duration_s || resume?.d;
  const chapters = chapterCount(manifest);
  const metaLine = [
    !manifest && !details && `${KINDS[item.kind] || item.kind} · ${formatBytes(item.bytes)} · ${item.member_count} ${item.member_count === 1 ? 'file' : 'files'}`,
    videoCount > 1 ? `${videoCount} videos` : runtime > 0 && formatRuntime(runtime),
    chapters > 1 && `${chapters} chapters`,
    item.shared && `Shared${item.owner_name ? ` by ${item.owner_name}` : ''}`,
    resume && `${formatTime(resume.t)} watched`,
  ].filter(Boolean).join(' · ');

  const descId = `fridge-card-desc-${item.library_id}`;
  const progressPct = resume && resume.d > 0 ? Math.min(100, Math.round((resume.t / resume.d) * 100)) : 0;

  return (
    <li ref={cardRef} className="fridge-card fridge-tile" data-active={isSelected ? 'true' : undefined}>
      <div className="fridge-card__poster">
        {!wide && !view.portrait && (meta.loading || view.pending) ? (
          <Skeleton className="h-full w-full rounded-none" />
        ) : (
          <WideArt wide={wide} portrait={view.portrait} seed={item.library_id} title={title} onError={artwork.refresh} />
        )}
        <span className="fridge-tile__play" aria-hidden="true"><Play fill="currentColor" /></span>
        {progressPct > 0 && (
          <span className="fridge-progress" aria-hidden="true">
            <span className="fridge-progress__fill" style={{ width: `${progressPct}%` }} />
          </span>
        )}
      </div>
      <div className="fridge-card__row">
        <button
          ref={buttonRef}
          type="button"
          className="fridge-card__trigger"
          aria-label={`${isSelected ? 'Hide' : 'Browse'} ${title}`}
          aria-expanded={isSelected}
          aria-describedby={descId}
          onClick={onToggle}
        >
          <strong className="fridge-card__title">{title}</strong>
          {view.detail && <span className="fridge-card__subtitle">{view.detail}</span>}
          <span id={descId} className="fridge-card__meta">
            {metaLine}
            <span className="fridge-state" data-tone={badge.tone}>{badge.label}</span>
          </span>
        </button>
        {onToggleWatchlist && (
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill fridge-pill--ghost fridge-pill--icon fridge-card__save"
            aria-pressed={Boolean(inWatchlist)}
            aria-label={inWatchlist ? `Remove ${title} from My List` : `Add ${title} to My List`}
            title={inWatchlist ? 'Remove from My List' : 'Add to My List'}
            onClick={() => onToggleWatchlist(item)}
          >
            <Bookmark aria-hidden="true" fill={inWatchlist ? 'currentColor' : 'none'} />
          </Button>
        )}
        {!item.shared && (
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill fridge-pill--ghost fridge-pill--icon fridge-card__share"
            aria-label={`Share ${title}`}
            title="Share"
            onClick={onShare}
          >
            <Share2 aria-hidden="true" />
          </Button>
        )}
      </div>
    </li>
  );
});

export default VodCard;
