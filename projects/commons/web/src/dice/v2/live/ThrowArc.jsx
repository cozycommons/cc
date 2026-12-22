import React from 'react';

export default function ThrowArc({ characteristics }) {
  const end = characteristics.includes('short') ? 67 : 130;
  const low = characteristics.includes('low');
  const curve = `M10 33 Q${(10 + end) / 2} ${low ? 8 : -20} ${end} 41`;
  return (
    <svg className="dv-flight" aria-hidden="true" viewBox="0 0 164 64" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <g transform="translate(17.2 0) scale(.8 1)">
        <ellipse cx="86" cy="60" rx="70" ry="2" fill="#EEE7D8" />
        <path d="M29 48v11h5l2-11m107 0v11h-5l-2-11" fill="#C9A27C" stroke="#7A5A40" strokeWidth="1.3" />
        <path d="M14 48h144v5H14z" fill="#E0BE97" stroke="#7A5A40" strokeWidth="1.3" />
        <path d="M14 48l11-10h122l11 10z" fill="#F3E3CC" stroke="#7A5A40" strokeWidth="1.3" />
        <path d="M86 38.5v9" stroke="#B0512E" strokeWidth="2.4" />
        <path d="M86 8v27" stroke="#A39CA0" strokeWidth="1.4" strokeDasharray="2 4" />
      </g>
      <path d={curve} stroke="#B0512E" strokeWidth="2.6" strokeDasharray="1 5" />
      <g className="dv-die-flight" style={{ offsetPath: `path('${curve}')`, animationDuration: low ? '520ms' : '640ms' }}>
        <g transform="translate(0 -5) rotate(14)">
          <rect x="-6.5" y="-6.5" width="13" height="13" rx="3" fill="#FFFFFF" stroke="#02020A" strokeWidth="1.5" />
          {[-3, 0, 3].map((pos) => <circle key={pos} cx={pos} cy={pos} r="1.3" fill="#02020A" />)}
        </g>
      </g>
    </svg>
  );
}
