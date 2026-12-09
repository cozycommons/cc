import React from 'react';

/* Jason Keung design system Tag, ported from
   .agents/skills/jason-keung-design/components/core/Tag.jsx.
   Hover feedback is a local addition (the source component didn't have
   one) so interactive tags read consistently with Button. */

export function Tag({ children, active = false, onClick, disabled = false, className = '' }) {
  const [hover, setHover] = React.useState(false);

  let background = active ? 'var(--ink-950)' : 'transparent';
  if (!active && !disabled && onClick && hover) {
    background = 'var(--surface-sunken, var(--neutral-100))';
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={className}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        fontFamily: 'var(--font-mono)',
        fontSize: '12px',
        textTransform: 'uppercase',
        letterSpacing: '0.06em',
        padding: '6px 12px',
        borderRadius: 'var(--radius-pill, 999px)',
        border: active ? '1.5px solid var(--ink-950)' : '1.5px solid var(--border-default, var(--neutral-300))',
        background,
        color: active ? 'var(--paper-50)' : 'var(--text-secondary, var(--neutral-600))',
        cursor: onClick && !disabled ? 'pointer' : 'default',
        opacity: disabled ? 0.5 : 1,
        transition: 'background 120ms var(--ease-standard, ease), border-color 120ms var(--ease-standard, ease), color 120ms var(--ease-standard, ease)',
      }}
    >
      {children}
    </button>
  );
}
