import React from 'react';

export default function ThrowArc({ characteristics }) {
  const end = characteristics.includes('short') ? 67 : 130;
  const low = characteristics.includes('low');
  const curve = `M10 33 Q${(10 + end) / 2} ${low ? 8 : -20} ${end} 41`;
  return (
    <svg className="dv-flight" aria-hidden="true" viewBox="0 0 164 64" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <g transform="translate(17.2 0) scale(.8 1)">
        <ellipse cx="86" cy="60" rx="70" ry="2" fill="#ede4d6" />
        <path d="M29 48v11h5l2-11m107 0v11h-5l-2-11" fill="#af784f" stroke="#72442e" strokeWidth="1.4" />
        <path d="M14 48h144v5H14z" fill="#d59f6a" stroke="#75492a" strokeWidth="1.3" />
        <path d="M14 48l11-10h122l11 10z" fill="#509987" stroke="#265e52" strokeWidth="1.4" />
        <path d="M86 39v8" stroke="#fff4d8" strokeWidth="2.8" />
        <path d="M86 8v27" stroke="#9d8e7a" strokeWidth="1.4" strokeDasharray="2 4" />
        <path d="M21 46h130" stroke="#b5decd" />
      </g>
      <path d={curve} stroke="#a44824" strokeWidth="2.6" strokeDasharray="1 5" />
      <path transform={`translate(${end} 41)`} d="M-9 -1l-4 -2M8 -3l5 -5M3 -8l1 -5" stroke="#d15d28" strokeWidth="2" />
      <g className="dv-die-flight" style={{ offsetPath: `path('${curve}')`, animationDuration: low ? '545ms' : '690ms' }}>
        <g transform="translate(0 -5) rotate(14)">
          <rect x="-6" y="-6" width="12" height="12" rx="2.5" fill="white" stroke="#603c26" strokeWidth="1.4" />
          {[-3, 0, 3].map((pos) => <circle key={pos} cx={pos} cy={pos} r="1.3" fill="#633011" />)}
        </g>
      </g>
    </svg>
  );
}
