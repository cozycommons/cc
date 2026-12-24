import React from 'react';

const TINTS = 6;

export function tintOf(seed) {
  let hash = 2166136261;
  for (const char of String(seed)) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0;
  return hash % TINTS;
}

export default function VodArt({ seed, title = '' }) {
  return (
    <div className="fridge-art" data-tint={tintOf(seed)} aria-hidden="true">
      {title && <span className="fridge-art__title" data-title={title} />}
    </div>
  );
}
