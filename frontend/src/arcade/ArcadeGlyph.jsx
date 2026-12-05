import React from 'react';

const RIGHT = 'M9 3h2v2h2v2h2v2h-2v2h-2v2H9v-3H2V6h7z';
const DROP = 'M6 2h4v5h3v2h-2v2H9v2H7v-2H5V9H3V7h3z';
const ROTATE_RIGHT = 'M5 2h6v2h2v2h2v2h-2v2h-2v2H9v-2H7V8h4V6H9V4H6v2H4v5H2V5h1V3h2z';

const GLYPHS = {
  right: {path: RIGHT},
  left: {path: RIGHT, mirror: true},
  soft: {path: DROP},
  hard: {path: DROP + 'M3 14h10v2H3z'},
  cw: {path: ROTATE_RIGHT},
  ccw: {path: ROTATE_RIGHT, mirror: true},
};

// Decorative touch-control artwork. Keep the button's accessible name on the button.
export default function ArcadeGlyph({action, size = 32}) {
  const glyph = GLYPHS[action];
  if (!glyph) return null;
  return <svg viewBox="0 0 16 16" width={size} height={size} shapeRendering="crispEdges" aria-hidden="true">
    <path fill="currentColor" d={glyph.path} transform={glyph.mirror ? 'translate(16 0) scale(-1 1)' : undefined}/>
  </svg>;
}
