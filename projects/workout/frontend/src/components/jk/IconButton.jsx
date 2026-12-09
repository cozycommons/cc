import React from 'react';

/* Jason Keung design system IconButton, ported from
   .agents/skills/jason-keung-design/components/core/IconButton.jsx.
   `active` is a local addition (not in the source kit) for toggle-style
   icon buttons (e.g. "show canvas"), following the same selected-state
   convention as Tag. */

const sizes = { sm: 30, md: 36, lg: 44 };

export function IconButton({
  children,
  size = 'md',
  variant = 'ghost',
  active = false,
  disabled = false,
  onClick,
  title,
  label,
  className = '',
}) {
  const [hover, setHover] = React.useState(false);
  const d = sizes[size] || sizes.md;
  const isSolid = variant === 'solid' || active;

  return (
    <button
      type="button"
      aria-label={label || title}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center justify-center ${className}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        width: d,
        height: d,
        flexShrink: 0,
        borderRadius: 'var(--radius-md)',
        border: isSolid ? '1.5px solid var(--ink-950)' : '1.5px solid transparent',
        background: isSolid
          ? hover
            ? 'var(--neutral-800)'
            : 'var(--ink-950)'
          : hover
            ? 'var(--surface-sunken, var(--neutral-100))'
            : 'transparent',
        color: isSolid ? 'var(--paper-50)' : 'var(--text-secondary, var(--neutral-600))',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        transition: 'background 120ms var(--ease-standard, ease), color 120ms var(--ease-standard, ease)',
      }}
    >
      {children}
    </button>
  );
}
