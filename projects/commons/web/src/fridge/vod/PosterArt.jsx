import React, { useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import DriveThumb from './DriveThumb.jsx';
import { tintOf } from './VodArt.jsx';

export default function PosterArt({ title, artwork }) {
  const { url, pending } = artwork.poster(title.posterPath);
  const [failed, setFailed] = useState('');

  if (url && failed !== url) {
    return (
      <img
        src={url}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => {
          setFailed(url);
          artwork.refresh();
        }}
      />
    );
  }
  if (pending) return <Skeleton className="fridge-poster__pending" />;
  return (
    <div className="fridge-poster__plain" data-tint={tintOf(title.slug)} aria-hidden="true">
      <DriveThumb ids={title.thumbIds.slice(0, 1)} width={160} />
      <span className="fridge-poster__name" data-title={title.title} />
    </div>
  );
}
