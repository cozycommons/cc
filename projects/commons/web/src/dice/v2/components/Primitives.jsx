import React, { useEffect } from 'react';
import { AlertCircle, RefreshCw, X } from 'lucide-react';

export function SegmentedControl({ options, value, onChange, ariaLabel, role = 'tablist' }) {
  const itemRole = role === 'radiogroup' ? 'radio' : 'tab';
  const handleKeyDown = (event, index) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = options[(index + delta + options.length) % options.length];
    if (next) onChange(next.value);
  };

  return (
    <div
      className="dice-v2-segmented"
      role={role}
      aria-label={ariaLabel}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((option, index) => {
        const active = option.value === value;
        const selectedAttr = itemRole === 'radio'
          ? { 'aria-checked': active }
          : { 'aria-selected': active };
        return (
          <button
            key={option.value}
            type="button"
            role={itemRole}
            {...selectedAttr}
            className="dice-v2-segmented-item"
            onClick={() => onChange(option.value)}
            onKeyDown={(e) => handleKeyDown(e, index)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function BottomSheet({ open, onClose, title, subtitle, children }) {
  useEffect(() => {
    if (!open) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="dice-v2-sheet-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dice-v2-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h2 className="dice-v2-display text-2xl">{title}</h2>
            {subtitle && (
              <p className="text-sm mt-0.5" style={{ color: 'var(--dice-ink-secondary)' }}>
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Close"
            className="dice-v2-btn dice-v2-btn-ghost shrink-0"
            style={{ width: 44, padding: 0 }}
            onClick={onClose}
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}) {
  return (
    <BottomSheet open={open} onClose={onCancel} title={title}>
      <p className="text-sm leading-relaxed mb-5" style={{ color: 'var(--dice-ink-secondary)' }}>
        {message}
      </p>
      <div className="grid grid-cols-2 gap-3">
        <button
          type="button"
          className="dice-v2-btn dice-v2-btn-secondary w-full"
          disabled={busy}
          onClick={onCancel}
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          className={`dice-v2-btn w-full ${destructive ? 'dice-v2-btn-danger' : 'dice-v2-btn-primary'}`}
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? 'Working…' : confirmLabel}
        </button>
      </div>
    </BottomSheet>
  );
}

export function PlayerAvatar({ name = '?', url = null, size = 36 }) {
  const initials = String(name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || '')
    .join('') || '?';

  if (url) {
    return (
      <img
        src={url}
        alt={name}
        width={size}
        height={size}
        loading="lazy"
        className="rounded-full object-cover shrink-0"
        style={{
          width: size,
          height: size,
          border: '1px solid var(--dice-border)',
          background: 'var(--dice-surface-muted)',
        }}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className="rounded-full inline-flex items-center justify-center shrink-0 font-bold"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(11, Math.round(size * 0.36)),
        background: 'var(--dice-surface-muted)',
        color: 'var(--dice-ink-secondary)',
        border: '1px solid var(--dice-border)',
      }}
    >
      {initials}
    </span>
  );
}

export function LoadingSkeleton({ rows = 3 }) {
  return (
    <div className="space-y-3" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="dice-v2-card p-4 space-y-2.5">
          <div className="dice-v2-skeleton h-3 w-24" />
          <div className="dice-v2-skeleton h-5 w-3/4" />
          <div className="dice-v2-skeleton h-3 w-1/2" />
        </div>
      ))}
    </div>
  );
}

export function ErrorBanner({ error, onRetry, title = 'Something went wrong' }) {
  if (!error) return null;
  const message = typeof error === 'string' ? error : error.message || 'Please try again.';
  return (
    <div
      role="alert"
      className="rounded-2xl p-4 flex items-start justify-between gap-3"
      style={{ background: 'var(--dice-danger-soft)', border: '1px solid rgba(184, 50, 39, 0.25)' }}
    >
      <div className="flex items-start gap-2.5 min-w-0">
        <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" style={{ color: 'var(--dice-danger)' }} />
        <div className="min-w-0">
          <p className="text-sm font-semibold" style={{ color: 'var(--dice-danger)' }}>{title}</p>
          <p className="text-sm mt-0.5 break-words" style={{ color: 'var(--dice-ink)' }}>{message}</p>
        </div>
      </div>
      {onRetry && (
        <button
          type="button"
          className="dice-v2-btn dice-v2-btn-secondary shrink-0"
          style={{ minHeight: 38, padding: '0 12px', fontSize: 13 }}
          onClick={onRetry}
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Retry
        </button>
      )}
    </div>
  );
}

export function EmptyCard({ title, message, action = null }) {
  return (
    <div className="dice-v2-card p-6 text-center">
      <h3 className="dice-v2-display text-2xl">{title}</h3>
      {message && (
        <p className="text-sm mt-1.5" style={{ color: 'var(--dice-ink-secondary)' }}>
          {message}
        </p>
      )}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}
