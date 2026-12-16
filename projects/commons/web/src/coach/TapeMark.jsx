import React from 'react';

export default function TapeMark({ size = 28 }) {
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" focusable="false">
      <rect x="2" y="7" width="44" height="34" rx="5" fill="#222b2e" stroke="#fff5df" strokeWidth="2.5" />
      <rect x="5" y="10.5" width="38" height="6" rx="2" fill="#fff5df" />
      <path fill="#f4b253" d="M15 10.5h7l-4 6h-7z" />
      <path fill="#e87044" d="M21 10.5h7l-4 6h-7z" />
      <path fill="#709b90" d="M27 10.5h7l-4 6h-7z" />
      <g fill="none" stroke="#fff5df" strokeWidth="4">
        <circle cx="12" cy="25" r="5" />
        <circle cx="36" cy="25" r="5" />
      </g>
      <path fill="#f4b253" d="M21 20v10l8-5z" />
      <path fill="#82978b" d="M9 39l3-5h24l3 5z" />
      <circle cx="15" cy="37" r="1.4" fill="#222b2e" />
      <circle cx="33" cy="37" r="1.4" fill="#222b2e" />
    </svg>
  );
}
