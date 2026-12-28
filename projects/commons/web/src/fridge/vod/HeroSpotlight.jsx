import React, { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Check, ChevronLeft, ChevronRight, Info, Play, Plus, Volume2, VolumeX, X } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';
import { formatRuntime } from './present.js';
import { useCapturedPoster } from './vodPosters.js';
import { chapterCount, stateBadge, videosOf } from './vodSearch.js';
import { watchlistKeyForLibrary, watchlistKeyForTitle } from './vodWatchlist.js';
import LivePreviewVideo from './LivePreviewVideo.jsx';
import WideArt from './WideArt.jsx';

const AUTO_ADVANCE_MS = 9000;

export default function HeroSpotlight({
  slides,
  vodMeta,
  describe,
  artwork,
  cacheItems,
  watchlistSet,
  onPlaySlide,
  onDetailsSlide,
  onToggleWatchlist,
  onDismissResume,
  livePreviewEnabled = false,
  ticket = null,
  previewPaused = false,
  // Legacy single-slide props for backward compatibility
  item,
  path,
  resume,
  meta,
  view,
  onPlay,
  onDetails,
}) {
  const slideList = useMemo(() => {
    if (Array.isArray(slides)) return slides.filter(Boolean);
    if (item && view) {
      return [{ type: resume ? 'resume' : 'library', item, path, resume, meta, view }];
    }
    return [];
  }, [slides, item, path, resume, meta, view]);

  const [index, setIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [previewMuted, setPreviewMuted] = useState(true);
  const [previewReady, setPreviewReady] = useState(false);

  const count = slideList.length;
  const safeIndex = count > 0 ? Math.min(index, count - 1) : 0;
  const activeSlide = slideList[safeIndex] || null;
  const paused = hovered || focused || (previewReady && !previewMuted);

  const activeKind = activeSlide ? (activeSlide.kind || activeSlide.type) : null;
  const activeLibId = activeSlide && activeKind !== 'title' ? activeSlide.item?.library_id : null;
  const activePath = activeSlide && activeKind !== 'title' ? activeSlide.path : null;
  const activeSlideKey = activeSlide
    ? (activeSlide.key || activeSlide.id || activeSlide.title?.slug || `${activeKind}-${activeLibId || ''}-${activePath || ''}`)
    : '';

  useEffect(() => {
    if (count > 0 && index >= count) setIndex(0);
  }, [count, index]);

  useEffect(() => {
    setPreviewReady(false);
  }, [activeSlideKey, safeIndex]);

  useEffect(() => {
    if (count <= 1 || paused) return undefined;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return undefined;
    }
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setIndex((current) => (current + 1) % count);
    }, AUTO_ADVANCE_MS);
    return () => window.clearInterval(id);
  }, [count, paused]);

  const captured = useCapturedPoster(activeLibId, activePath);

  if (!activeSlide) return null;

  const isTitleSlide = activeKind === 'title';
  const hasMultiple = count > 1;

  let activeView;
  let eyebrow = '';
  let headline = '';
  let place = '';
  let detailLine = '';
  let synopsis = '';
  let facts = '';
  let slideResume = null;
  let chapters = 0;
  let wideArtProps;
  let watchKey = '';
  let canPlay = true;
  let previewIsHot = false;
  let previewLibId = null;
  let previewPath = null;
  let previewStart = 0;

  if (isTitleSlide) {
    const titleObj = activeSlide.title;
    const posterInfo = artwork?.poster?.(titleObj.posterPath) || { url: '' };
    activeView = { title: titleObj.title };
    eyebrow = `${titleObj.playable ? 'Play in Fridge' : 'Featured'} · ${titleObj.type === 'movie' ? 'Movie' : 'Series'}`;
    headline = titleObj.title;
    synopsis = titleObj.synopsis || '';
    facts = [
      titleObj.year,
      ...(titleObj.genres || []).slice(0, 2),
      titleObj.type !== 'movie' && titleObj.seasonCount > 1 && `${titleObj.seasonCount} seasons`,
      titleObj.type !== 'movie' && titleObj.episodeCount > 0
        && `${titleObj.episodeCount.toLocaleString()} ${titleObj.episodeCount === 1 ? 'episode' : 'episodes'}`,
    ].filter(Boolean).join(' · ');
    wideArtProps = {
      wide: titleObj.wide ? posterInfo.url : '',
      portrait: titleObj.wide ? '' : posterInfo.url,
      thumbIds: titleObj.thumbIds,
      seed: titleObj.slug,
      width: 1280,
      eager: true,
      onError: artwork?.refresh,
    };
    watchKey = activeSlide.watchlistId || watchlistKeyForTitle(titleObj);
    canPlay = Boolean(titleObj.playable);
    const playableMember = titleObj.playable?.entry?.member;
    if (playableMember?.state === 'hot') {
      previewIsHot = true;
      previewLibId = titleObj.playable.item.library_id;
      previewPath = playableMember.path;
      previewStart = 0;
    }
  } else {
    const slideItem = activeSlide.item;
    const slidePath = activeSlide.path;
    const slideMeta = activeSlide.meta ?? vodMeta?.[slideItem.library_id];
    slideResume = activeSlide.resume || null;
    activeView = activeSlide.view ?? describe?.(slideItem, slidePath);
    if (!activeView) return null;
    const matchedMember = slideMeta?.members?.find((candidate) => candidate.path === slidePath);
    const previewMember = matchedMember || videosOf(slideMeta?.members)[0] || null;
    const manifest = slideMeta?.manifest;
    const badge = stateBadge(slideItem, matchedMember ? [matchedMember] : slideMeta?.members, cacheItems);
    previewIsHot = previewMember?.state === 'hot';
    previewLibId = slideItem.library_id;
    previewPath = slidePath || previewMember?.path || '';
    previewStart = slideResume?.t > 0 ? slideResume.t : 0;
    chapters = chapterCount(manifest, slidePath);
    const duration = slideResume?.d
      || manifest?.videos?.find((video) => video.path === slidePath)?.duration_s
      || manifest?.duration_s
      || 0;
    [, headline, place] = /^(.{12,}?)\s+—\s+(.+)$/.exec(activeView.title) || [null, activeView.title, ''];
    const ready = badge.tone === 'ready' || badge.tone === 'pinned';
    const eyebrowLead = slideResume
      ? 'Continue watching'
      : ready
        ? 'Ready in Fridge'
        : badge.tone === 'thawing'
          ? badge.label
          : 'In your Fridge';
    eyebrow = `${eyebrowLead} · ${activeView.kind}`;
    detailLine = [place, activeView.detail].filter(Boolean).join(' · ');
    facts = [
      activeView.year,
      duration > 0 && formatRuntime(duration),
      chapters > 1 && `${chapters} chapters`,
      slideResume && `${formatTime(Math.max(0, slideResume.d - slideResume.t))} left`,
    ].filter(Boolean).join(' · ');
    wideArtProps = {
      wide: activeView.wide || (activeView.portrait ? '' : captured),
      portrait: activeView.portrait,
      thumbIds: activeView.thumbIds,
      seed: slideItem.library_id,
      width: 1280,
      eager: true,
      onError: artwork?.refresh,
    };
    watchKey = activeSlide.watchlistId || watchlistKeyForLibrary(slideItem.library_id);
  }

  const inWatchlist = Boolean(watchlistSet && watchKey && watchlistSet.has(watchKey));
  const showPreviewControls = Boolean(livePreviewEnabled && !previewPaused && previewIsHot && previewReady);

  const handlePlay = () => {
    if (onPlaySlide) onPlaySlide(activeSlide);
    else onPlay?.();
  };

  const handleDetails = () => {
    if (onDetailsSlide) onDetailsSlide(activeSlide);
    else onDetails?.();
  };

  const step = (delta) => {
    setIndex((current) => (current + delta + count) % count);
  };

  return (
    <section
      className="fridge-hero"
      aria-label={activeView.title}
      aria-roledescription={hasMultiple ? 'carousel' : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div className="fridge-hero__backdrop" aria-hidden="true">
        <WideArt {...wideArtProps} />
        <LivePreviewVideo
          active={Boolean(livePreviewEnabled && !previewPaused)}
          isHot={previewIsHot}
          libraryId={previewLibId}
          memberPath={previewPath}
          ticket={ticket}
          startTime={previewStart}
          dwellMs={1000}
          muted={previewMuted}
          onReady={setPreviewReady}
        />
      </div>
      <div className="fridge-hero__body">
        <p className="fridge-hero__eyebrow">{eyebrow}</p>
        <h2 className="fridge-hero__title" aria-label={activeView.title}>
          {headline.split(/\s+(?=b2b\s)/i).map((part, partIndex) => (
            <React.Fragment key={partIndex}>
              {partIndex > 0 && ' '}
              <span className="fridge-hero__name">{part}</span>
            </React.Fragment>
          ))}
        </h2>
        {detailLine && <p className="fridge-hero__detail">{detailLine}</p>}
        {synopsis && <p className="fridge-hero__detail fridge-hero__synopsis">{synopsis}</p>}
        {facts && <p className="fridge-hero__facts">{facts}</p>}
        {slideResume && slideResume.d > 0 && (
          <span className="fridge-hero__track" aria-hidden="true">
            <span style={{ width: `${Math.min(100, (slideResume.t / slideResume.d) * 100)}%` }} />
          </span>
        )}
        <div className="fridge-hero__actions">
          {canPlay ? (
            <Button type="button" className="fridge-pill fridge-hero__play" onClick={handlePlay}>
              <Play fill="currentColor" aria-hidden="true" />
              {slideResume ? `Resume ${formatTime(slideResume.t)}` : 'Play'}
            </Button>
          ) : (
            <Button type="button" className="fridge-pill fridge-hero__play" onClick={handleDetails}>
              <Info aria-hidden="true" />
              Details
            </Button>
          )}
          {canPlay && (
            <Button type="button" variant="ghost" className="fridge-pill fridge-glass" onClick={handleDetails}>
              <Info aria-hidden="true" />
              {!isTitleSlide && chapters > 0 ? 'Chapters & Details' : 'Details'}
            </Button>
          )}
          {onToggleWatchlist && watchKey && (
            <Button
              type="button"
              variant="ghost"
              className="fridge-pill fridge-glass"
              aria-pressed={inWatchlist}
              aria-label={inWatchlist ? `Remove ${activeView.title} from My List` : `Add ${activeView.title} to My List`}
              onClick={() => onToggleWatchlist(watchKey, activeSlide)}
            >
              {inWatchlist ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
              {inWatchlist ? 'In My List' : 'My List'}
            </Button>
          )}
          {activeKind === 'resume' && onDismissResume && (
            <Button
              type="button"
              variant="ghost"
              className="fridge-pill fridge-pill--icon fridge-glass"
              aria-label={`Remove ${activeView.title} from Continue Watching`}
              title="Remove from Continue Watching"
              onClick={() => onDismissResume(activeSlide.item.library_id, activeSlide.path)}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {showPreviewControls && (
        <>
          <span className="fridge-preview__pill fridge-hero__preview-pill">Live preview</span>
          <button
            type="button"
            className="fridge-preview__mute fridge-hero__mute"
            aria-pressed={!previewMuted}
            aria-label={previewMuted ? 'Unmute live preview' : 'Mute live preview'}
            title={previewMuted ? 'Unmute live preview' : 'Mute live preview'}
            onClick={() => setPreviewMuted((muted) => !muted)}
          >
            {previewMuted ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
          </button>
        </>
      )}
      {hasMultiple && (
        <>
          <button
            type="button"
            className="fridge-hero__nav"
            data-side="left"
            aria-label="Previous featured pick"
            onClick={() => step(-1)}
          >
            <ChevronLeft aria-hidden="true" />
          </button>
          <button
            type="button"
            className="fridge-hero__nav"
            data-side="right"
            aria-label="Next featured pick"
            onClick={() => step(1)}
          >
            <ChevronRight aria-hidden="true" />
          </button>
          <div className="fridge-hero__dots" role="tablist" aria-label="Featured picks">
            {slideList.map((slide, idx) => (
              <button
                key={slide.key || slide.id || slide.title?.slug || `${slide.kind || slide.type}-${slide.item?.library_id || idx}-${slide.path || ''}`}
                type="button"
                role="tab"
                aria-selected={idx === safeIndex}
                aria-label={`Featured pick ${idx + 1} of ${count}`}
                className="fridge-hero__dot"
                onClick={() => setIndex(idx)}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
