import React from 'react';

/* Inline status/error text, following the tone convention from
   .agents/skills/jason-keung-design/components/feedback/Toast.jsx
   (not a literal port — that component is a floating toast; this is
   the inline-text equivalent used throughout forms and sync states). */

const toneColor = {
  danger: 'var(--accent-berry)',
  success: 'var(--accent-moss)',
  info: 'var(--accent-sky-deep, var(--accent-sky))',
  neutral: 'var(--text-secondary, var(--neutral-600))',
};

export function StatusMessage({ tone = 'neutral', children, className = '' }) {
  return (
    <p
      className={className}
      style={{ fontFamily: 'var(--font-body)', fontSize: '12px', color: toneColor[tone] || toneColor.neutral }}
    >
      {children}
    </p>
  );
}
