import React from 'react';
import { Play, X } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';
import { useCapturedPoster } from './vodPosters.js';
import WideArt from './WideArt.jsx';

const MediaTile = React.memo(function MediaTile({ libraryId, path, view, artwork, badge, resume, onPlay, onDismiss, buttonRef }) {
  const captured = useCapturedPoster(libraryId, path);
  const progress = resume && !resume.done && resume.d > 0 ? Math.min(100, (resume.t / resume.d) * 100) : 0;
  return (
    <li className="fridge-card fridge-tile">
      <div className="fridge-card__poster">
        <WideArt
          wide={view.wide || (view.portrait || view.pending ? '' : captured)}
          portrait={view.portrait}
          thumbIds={view.pending ? [] : view.thumbIds}
          seed={`${libraryId}/${path}`}
          title={view.title}
          onError={artwork.refresh}
        />
        <span className="fridge-tile__play" aria-hidden="true"><Play fill="currentColor" /></span>
        {progress > 0 && (
          <span className="fridge-progress" aria-hidden="true">
            <span className="fridge-progress__fill" style={{ width: `${progress}%` }} />
          </span>
        )}
      </div>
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
