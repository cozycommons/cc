import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Download, ExternalLink, X } from 'lucide-react';
import { imageVariantUrl } from '../../imageUpload.js';

export function PhotoLightbox({ photos, index, onChangeIndex, onClose }) {
  const active = index !== null && photos[index] ? photos[index] : null;

  useEffect(() => {
    if (!active) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight' && index < photos.length - 1) onChangeIndex(index + 1);
      if (e.key === 'ArrowLeft' && index > 0) onChangeIndex(index - 1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [active, index, onChangeIndex, onClose, photos.length]);

  if (!active) return null;

  const displaySrc = imageVariantUrl(active.image_url, 'display');
  const originalSrc = imageVariantUrl(active.image_url, 'original', true);
  const author = active.author_name || active.display_name || 'Player';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Photo viewer"
      className="fixed inset-0 z-[70] flex flex-col justify-between"
      style={{
        background: 'rgba(18, 16, 14, 0.96)',
        paddingTop: 'env(safe-area-inset-top, 0px)',
        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Top Bar */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 text-white">
        <div className="min-w-0">
          <p className="text-sm font-semibold truncate">{author}</p>
          <p className="text-xs opacity-70 dice-v2-mono">
            {index + 1} / {photos.length}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <a
            href={originalSrc}
            download
            aria-label="Download original photo"
            className="inline-flex items-center justify-center rounded-full"
            style={{ width: 44, height: 44, background: 'rgba(255,255,255,0.14)', color: '#fff' }}
          >
            <Download className="w-5 h-5" />
          </a>
          <button
            type="button"
            aria-label="Close photo viewer"
            onClick={onClose}
            className="inline-flex items-center justify-center rounded-full"
            style={{ width: 44, height: 44, background: 'rgba(255,255,255,0.14)', color: '#fff' }}
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Image Stage */}
      <div className="relative flex-1 flex items-center justify-center px-3 min-h-0">
        {index > 0 && (
          <button
            type="button"
            aria-label="Previous photo"
            onClick={() => onChangeIndex(index - 1)}
            className="absolute left-3 z-10 inline-flex items-center justify-center rounded-full"
            style={{ width: 44, height: 44, background: 'rgba(0,0,0,0.55)', color: '#fff' }}
          >
            <ChevronLeft className="w-6 h-6" />
          </button>
        )}

        <img
          src={displaySrc}
          alt={active.body || `Photo by ${author}`}
          className="max-w-full max-h-full object-contain rounded-xl"
        />

        {index < photos.length - 1 && (
          <button
            type="button"
            aria-label="Next photo"
            onClick={() => onChangeIndex(index + 1)}
            className="absolute right-3 z-10 inline-flex items-center justify-center rounded-full"
            style={{ width: 44, height: 44, background: 'rgba(0,0,0,0.55)', color: '#fff' }}
          >
            <ChevronRight className="w-6 h-6" />
          </button>
        )}
      </div>

      {/* Bottom Caption & Match Link */}
      <div className="px-4 py-3 text-white flex items-center justify-between gap-3">
        <p className="text-sm opacity-90 truncate">
          {active.body || ''}
        </p>
        {active.game_id && (
          <Link
            to={`/dice/game/${active.game_id}`}
            onClick={onClose}
            className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-2 rounded-full shrink-0"
            style={{ background: 'rgba(255,255,255,0.16)', color: '#fff' }}
          >
            View match
            <ExternalLink className="w-3.5 h-3.5" />
          </Link>
        )}
      </div>
    </div>
  );
}

export default function PhotoStrip({ photos = [], layout = 'strip' }) {
  const [openIndex, setOpenIndex] = useState(null);
  const validPhotos = photos.filter((p) => p?.image_url);
  if (validPhotos.length === 0) return null;

  return (
    <>
      {layout === 'grid' ? (
        <div className="grid grid-cols-3 gap-2">
          {validPhotos.map((photo, idx) => (
            <button
              key={photo.id || photo.image_url || idx}
              type="button"
              onClick={() => setOpenIndex(idx)}
              className="relative aspect-square rounded-xl overflow-hidden block focus-visible:outline"
              style={{ border: '1px solid var(--dice-border)', background: 'var(--dice-surface-muted)' }}
              aria-label={`Open photo ${idx + 1}`}
            >
              <img
                src={imageVariantUrl(photo.image_url, 'thumb')}
                alt={photo.body || 'Match photo'}
                loading="lazy"
                className="w-full h-full object-cover"
              />
            </button>
          ))}
        </div>
      ) : (
        <div className="dice-v2-hscroll">
          {validPhotos.map((photo, idx) => (
            <button
              key={photo.id || photo.image_url || idx}
              type="button"
              onClick={() => setOpenIndex(idx)}
              className="relative rounded-2xl overflow-hidden block"
              style={{
                width: 124,
                height: 124,
                border: '1px solid var(--dice-border)',
                background: 'var(--dice-surface-muted)',
              }}
              aria-label={`Open photo ${idx + 1}`}
            >
              <img
                src={imageVariantUrl(photo.image_url, 'thumb')}
                alt={photo.body || 'Dice photo'}
                loading="lazy"
                className="w-full h-full object-cover"
              />
            </button>
          ))}
        </div>
      )}

      <PhotoLightbox
        photos={validPhotos}
        index={openIndex}
        onChangeIndex={setOpenIndex}
        onClose={() => setOpenIndex(null)}
      />
    </>
  );
}
