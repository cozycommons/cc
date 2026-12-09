import React from 'react';

/* Jason Keung design system Button, ported from
   .agents/skills/jason-keung-design/components/core/Button.jsx.
   `danger` is a local addition (not in the source kit) for destructive
   actions, following the same variant/hover pattern as the others. */

const sizeStyles = {
  sm: { padding: '8px 16px', fontSize: '14px' },
  md: { padding: '11px 22px', fontSize: '15px' },
  lg: { padding: '14px 28px', fontSize: '16px' },
};

const variantStyles = {
  primary: {
    background: 'var(--ink-950)',
    color: 'var(--paper-50)',
    border: '1.5px solid var(--ink-950)',
  },
  accent: {
    background: 'var(--accent-moss)',
    color: '#fff',
    border: '1.5px solid var(--accent-moss)',
  },
  secondary: {
    background: 'transparent',
    color: 'var(--text-primary, var(--neutral-800))',
    border: '1.5px solid var(--border-default, var(--neutral-300))',
  },
  ghost: {
    background: 'transparent',
    color: 'var(--text-primary, var(--neutral-800))',
    border: '1.5px solid transparent',
  },
  danger: {
    background: 'rgba(156,59,59,0.12)',
    color: 'var(--accent-berry)',
    border: '1.5px solid rgba(156,59,59,0.35)',
  },
};

export function Button({
  children,
  variant = 'primary',
  size = 'md',
  disabled = false,
  onClick,
  type = 'button',
  className = '',
}) {
  const [hover, setHover] = React.useState(false);
  const [active, setActive] = React.useState(false);

  const base = variantStyles[variant] || variantStyles.primary;
  const sz = sizeStyles[size] || sizeStyles.md;

  let bg = base.background;
  if (!disabled && hover) {
    if (variant === 'primary') bg = 'var(--neutral-800)';
    else if (variant === 'accent') bg = 'var(--accent-moss-deep)';
    else if (variant === 'secondary') bg = 'var(--surface-sunken, var(--neutral-100))';
    else if (variant === 'ghost') bg = 'var(--surface-sunken, var(--neutral-100))';
    else if (variant === 'danger') bg = 'rgba(156,59,59,0.20)';
  }

  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      className={className}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => { setHover(false); setActive(false); }}
      onMouseDown={() => setActive(true)}
      onMouseUp={() => setActive(false)}
      style={{
        fontFamily: 'var(--font-body)',
        fontWeight: 600,
        borderRadius: 'var(--radius-md)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        transition: 'background 120ms var(--ease-standard, ease), transform 120ms var(--ease-standard, ease)',
        transform: active && !disabled ? 'scale(0.98)' : 'scale(1)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '8px',
        ...base,
        ...sz,
        background: bg,
      }}
    >
      {children}
    </button>
  );
}
