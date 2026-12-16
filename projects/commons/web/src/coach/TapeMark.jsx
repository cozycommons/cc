import React from 'react';

export default function TapeMark({ size = 32 }) {
  return (
    <svg viewBox="-2 -2 68 68" width={size} height={size} aria-hidden="true" focusable="false">
      <path fill="#fff5df" stroke="#fff5df" strokeLinejoin="round" strokeWidth="6.5" d="M8 22C15-3 49-3 56 22Q62 22 62 28V37Q62 42 55 43Q59 52 51 54Q51 63 42 59L36 55H28L22 59Q13 63 13 54Q5 52 9 43Q2 42 2 37V28Q2 22 8 22Z" />
      <g stroke="#201b2a" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round">
        <path fill="#b8acff" d="M6 34C6-7 58-7 58 34Z" />
        <path fill="#fcf8ef" d="M9 33Q9 10 32 10T55 33V37Q55 50 32 50T9 37Z" />
        <rect x="2" y="22" width="12" height="21" rx="5.5" fill="#b8acff" />
        <rect x="50" y="22" width="12" height="21" rx="5.5" fill="#b8acff" />
        <path stroke="#eae6ff" strokeWidth="2.6" d="M6 28v5M54 28v5" />
        <rect x="13" y="18" width="38" height="24" rx="11" fill="#242136" />
        <path d="M23 26v5M38 26l5 2.5-5 2.5" fill="none" stroke="#99ffe0" strokeWidth="4.2" />
        <path d="M30 33q2 2 4 0" fill="none" stroke="#99ffe0" strokeWidth="2" />
        <path d="M19 35h4m18 0h4" stroke="#ff9884" strokeWidth="2.6" />
        <path fill="#83ffe0" d="M17 43Q21 38 32 41Q43 38 47 43Q51 48 51 56Q50 63 42 59L36 55H28L22 59Q14 63 13 56Q13 48 17 43Z" />
        <path strokeWidth="3" d="M20 48h7m-3.5-3.5v7" />
        <path d="M38 44l6.5 4-6.5 4z" strokeWidth="1.2" fill="#201b2a" />
        <path fill="#ffefdc" d="M10 42Q13 40 17 43Q20 46 16 52Q14 55 11 53Q5 51 10 42ZM54 42Q51 40 47 43Q44 46 48 52Q50 55 53 53Q59 51 54 42Z" />
      </g>
    </svg>
  );
}
