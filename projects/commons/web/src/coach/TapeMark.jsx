import React from 'react';

export default function TapeMark({ size = 30 }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" focusable="false">
      <g stroke="#302434" strokeWidth="3.25" strokeLinejoin="round" strokeLinecap="round">
        <path d="M30 16L24 6m10 10 8-12" fill="none" />
        <path fill="#ff946b" d="M16 13L9 9Q5 8 5 13L6 26M47 13L55 9Q59 8 59 13L58 26" />
        <path d="M12 47q-2 4-1 10 2 5 8 2l6-8m27-4q2 4 1 10-2 5-8 2l-6-8" fill="#ff9566" />
        <rect x="3" y="12" rx="12" width="58" height="42" fill="#ffefcf" />
        <rect x="8" y="17" rx="10" width="48" height="29" fill="#302434" />
        <path d="M21 26v6M43 26v6" strokeWidth="5.5" stroke="#88ffe1" />
        <path d="M28 34q4 5 8 0" strokeWidth="3" stroke="#88ffe1" fill="none" />
        <path d="M15 36h5m24 0h5" stroke="#ff938a" />
        <path fill="#302434" stroke="none" d="M14 48h17v3H14z" />
        <circle fill="#ff755a" cx="47" cy="50" r="2.1" stroke="none" />
        <path d="M55 5v11m-5-5.5h10" strokeWidth="4" stroke="#ffcc67" />
      </g>
    </svg>
  );
}
