import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react';
import { imageVariantUrl } from '../../imageUpload.js';

export function PhotoLightbox({ photos, index, onChangeIndex, onClose }) {
  const photo = index === null ? null : photos[index];
  const isOpen = Boolean(photo);

  useEffect(() => {
    if (!isOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
      if (event.key === 'ArrowRight' && index < photos.length - 1) onChangeIndex(index + 1);
      if (event.key === 'ArrowLeft' && index > 0) onChangeIndex(index - 1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, index, onChangeIndex, onClose, photos.length]);

  if (!photo) return null;
  const author = photo.author_name || photo.display_name || 'Player';
  return (
    <div role="dialog" aria-modal="true" aria-label="Photo viewer" className="dv-lightbox">
      <div className="dv-lightbox-bar">
        <div className="dv-row-body">
          <p className="dv-row-title dv-truncate">{author}</p>
          <p style={{ fontSize: 13, opacity: 0.75 }}>{index + 1} of {photos.length}</p>
        </div>
        <a href={imageVariantUrl(photo.image_url, 'original', true)} download aria-label="Download original photo" className="dv-icon-btn">
          <Download size={22} />
        </a>
        <button type="button" aria-label="Close photo viewer" className="dv-icon-btn" onClick={onClose}>
          <X size={24} />
        </button>
      </div>
      <div className="dv-lightbox-stage">
        <img src={imageVariantUrl(photo.image_url, 'display')} alt={photo.body || `Photo by ${author}`} />
        {index > 0 && (
          <button type="button" aria-label="Previous photo" className="dv-lightbox-step dv-lightbox-prev" onClick={() => onChangeIndex(index - 1)}>
            <ChevronLeft size={36} />
          </button>
        )}
        {index < photos.length - 1 && (
          <button type="button" aria-label="Next photo" className="dv-lightbox-step dv-lightbox-next" onClick={() => onChangeIndex(index + 1)}>
            <ChevronRight size={36} />
          </button>
        )}
      </div>
      <div className="dv-lightbox-bar">
        <p className="dv-row-body">{photo.body}</p>
        {photo.game_id && (
          <Link to={`/dice/game/${photo.game_id}`} onClick={onClose} className="dv-btn dv-btn-sm">View match</Link>
        )}
      </div>
    </div>
  );
}

export default function PhotoStrip({ photos = [], layout = 'strip' }) {
  const [openIndex, setOpenIndex] = useState(null);
  const shownPhotos = photos.filter((photo) => photo?.image_url);
  if (shownPhotos.length === 0) return null;
  const isGrid = layout === 'grid';
  return (
    <>
      <div className={isGrid ? 'dv-photo-grid' : 'dv-photos'}>
        {shownPhotos.map((photo, index) => (
          <button
            key={photo.id || photo.image_url}
            type="button"
            className="dv-photo"
            aria-label={`Open photo ${index + 1}`}
            onClick={() => setOpenIndex(index)}
          >
            <img src={imageVariantUrl(photo.image_url, isGrid ? 'display' : 'thumb')} alt={photo.body || ''} loading="lazy" />
          </button>
        ))}
      </div>
      <PhotoLightbox photos={shownPhotos} index={openIndex} onChangeIndex={setOpenIndex} onClose={() => setOpenIndex(null)} />
    </>
  );
}
