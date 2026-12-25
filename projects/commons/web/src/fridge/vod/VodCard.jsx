import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Bookmark, Play, Share2, Volume2, VolumeX } from 'lucide-react';
import { formatBytes, formatTime } from '../fridgeContent.js';
import { formatRuntime, presentLibrary } from './present.js';
import { useVodMeta } from './useVodMeta.js';
import { useCapturedPoster } from './vodPosters.js';
import { libraryResumeSummary } from './vodResume.js';
import { chapterCount, stateBadge, videosOf } from './vodSearch.js';
import LivePreviewVideo from './LivePreviewVideo.jsx';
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
  livePreviewEnabled = false,
}) {
  const cardRef = useRef(null);
  const [hovering, setHovering] = useState(false);
  const [previewReady, setPreviewReady] = useState(false);
  const [previewMuted, setPreviewMuted] = useState(true);
  const needsMeta = !knownMeta || Boolean(knownMeta.loading);
  const ownMeta = useVodMeta(item.library_id, needsMeta, ticket, cardRef);
  const meta = !needsMeta ? knownMeta : (ownMeta.loading && knownMeta ? knownMeta : ownMeta);
  const { manifest } = meta;
  const view = presentLibrary({ item, meta, details, artwork });
  const { title } = view;
  const resume = libraryResumeSummary(item.library_id);
  const badge = stateBadge(item, meta.members, cacheItems);
  const videos = videosOf(meta.members);
  const videoCount = videos.length;
  const primaryVideo = videos.find((m) => m.path === item.entry) || videos[0] || null;
  const canPreview = Boolean(livePreviewEnabled && primaryVideo?.state === 'hot' && !isSelected);
  const showPreview = Boolean(hovering && canPreview && previewReady);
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
    <li
      ref={cardRef}
      className="fridge-card fridge-tile"
      data-active={isSelected ? 'true' : undefined}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') setHovering(true);
      }}
      onPointerLeave={() => {
        setHovering(false);
        setPreviewReady(false);
        setPreviewMuted(true);
      }}
    >
      <div className="fridge-card__poster">
        {!wide && !view.portrait && (meta.loading || view.pending) ? (
          <Skeleton className="h-full w-full rounded-none" />
        ) : (
          <WideArt wide={wide} portrait={view.portrait} seed={item.library_id} title={title} onError={artwork.refresh} />
        )}
        <LivePreviewVideo
          active={hovering && canPreview}
          isHot={primaryVideo?.state === 'hot'}
          libraryId={item.library_id}
          memberPath={primaryVideo?.path}
          ticket={ticket}
          startTime={resume?.t > 0 ? resume.t : 0}
          dwellMs={500}
          muted={previewMuted}
          onReady={setPreviewReady}
        />
        {showPreview && <span className="fridge-preview__pill fridge-card__preview-pill">Preview</span>}
        <span className="fridge-tile__play" aria-hidden="true"><Play fill="currentColor" /></span>
        {progressPct > 0 && (
          <span className="fridge-progress" aria-hidden="true">
            <span className="fridge-progress__fill" style={{ width: `${progressPct}%` }} />
          </span>
        )}
      </div>
      {showPreview && (
        <button
          type="button"
          className="fridge-preview__mute fridge-card__mute"
          aria-pressed={!previewMuted}
          aria-label={previewMuted ? 'Unmute live preview' : 'Mute live preview'}
          title={previewMuted ? 'Unmute live preview' : 'Mute live preview'}
          onClick={() => setPreviewMuted((muted) => !muted)}
        >
          {previewMuted ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
        </button>
      )}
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
