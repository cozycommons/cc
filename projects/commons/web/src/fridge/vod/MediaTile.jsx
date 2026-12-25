import React, { useState } from 'react';
import { Play, Volume2, VolumeX, X } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';
import { useCapturedPoster } from './vodPosters.js';
import LivePreviewVideo from './LivePreviewVideo.jsx';
import WideArt from './WideArt.jsx';

const MediaTile = React.memo(function MediaTile({
  libraryId,
  path,
  view,
  artwork,
  badge,
  resume,
  onPlay,
  onDismiss,
  buttonRef,
  livePreviewEnabled = false,
  isHot = false,
  ticket = null,
}) {
  const [hovering, setHovering] = useState(false);
  const [previewReady, setPreviewReady] = useState(false);
  const [previewMuted, setPreviewMuted] = useState(true);
  const captured = useCapturedPoster(libraryId, path);
  const progress = resume && !resume.done && resume.d > 0 ? Math.min(100, (resume.t / resume.d) * 100) : 0;
  const canPreview = Boolean(livePreviewEnabled && isHot);
  const showPreview = Boolean(hovering && canPreview && previewReady);

  return (
    <li
      className="fridge-card fridge-tile"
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
        <WideArt
          wide={view.wide || (view.portrait || view.pending ? '' : captured)}
          portrait={view.portrait}
          thumbIds={view.pending ? [] : view.thumbIds}
          seed={`${libraryId}/${path}`}
          title={view.title}
          onError={artwork.refresh}
        />
        <LivePreviewVideo
          active={hovering && canPreview}
          isHot={Boolean(isHot)}
          libraryId={libraryId}
          memberPath={path}
          ticket={ticket}
          startTime={resume?.t > 0 ? resume.t : 0}
          dwellMs={500}
          muted={previewMuted}
          onReady={setPreviewReady}
        />
        {showPreview && <span className="fridge-preview__pill fridge-card__preview-pill">Preview</span>}
        <span className="fridge-tile__play" aria-hidden="true"><Play fill="currentColor" /></span>
        {progress > 0 && (
          <span className="fridge-progress" aria-hidden="true">
            <span className="fridge-progress__fill" style={{ width: `${progress}%` }} />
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
      {onDismiss && (
        <button
          type="button"
          className="fridge-tile__dismiss"
          aria-label={`Remove ${view.title} from Continue Watching`}
          title="Remove from Continue Watching"
          onClick={onDismiss}
        >
          <X aria-hidden="true" />
        </button>
      )}
      <div className="fridge-card__row">
        <button
          ref={buttonRef}
          type="button"
          className="fridge-card__trigger"
          aria-label={progress > 0 ? `Resume ${view.title} from ${formatTime(resume.t)}` : `Play ${view.title}`}
          onClick={onPlay}
        >
          <strong className="fridge-card__title">{view.title}</strong>
          <span className="fridge-card__meta">
            {[view.detail, progress > 0 && `${formatTime(Math.max(0, resume.d - resume.t))} left`].filter(Boolean).join(' · ')}
            {badge && <span className="fridge-state" data-tone={badge.tone}>{badge.label}</span>}
          </span>
        </button>
      </div>
    </li>
  );
});

export default MediaTile;
