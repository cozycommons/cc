import React from 'react';
import VodCard from './VodCard.jsx';
import { watchlistKeyForLibrary } from './vodWatchlist.js';

export default function VodShelf({
  items,
  metas,
  detailsOf,
  artwork,
  selectedId,
  ticket,
  cacheItems,
  watchlistSet,
  onToggleWatchlist,
  onToggle,
  onShare,
  onMeta,
  cardRefs,
  livePreviewEnabled = false,
}) {
  if (!items || items.length === 0) return null;
  return (
    <ul className="fridge-shelf">
      {items.map((item) => (
        <VodCard
          key={item.library_id}
          item={item}
          knownMeta={metas[item.library_id]}
          details={detailsOf(item)}
          artwork={artwork}
          isSelected={selectedId === item.library_id}
          ticket={ticket}
          cacheItems={cacheItems}
          inWatchlist={Boolean(watchlistSet?.has(watchlistKeyForLibrary(item.library_id)))}
          onToggleWatchlist={onToggleWatchlist ? () => onToggleWatchlist(item) : undefined}
          onToggle={() => onToggle(item)}
          onShare={() => onShare(item)}
          onMeta={onMeta}
          livePreviewEnabled={livePreviewEnabled}
          buttonRef={(el) => {
            if (el) cardRefs.current.set(item.library_id, el);
            else cardRefs.current.delete(item.library_id);
          }}
        />
      ))}
    </ul>
  );
}
