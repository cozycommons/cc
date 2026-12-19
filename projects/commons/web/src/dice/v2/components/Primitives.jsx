import React, { useEffect, useRef } from 'react';
import { Minus, Plus, X } from 'lucide-react';
import { credentialImage } from '../../../credentialImages.js';
import { avatarIdentity, pipPositions } from '../../playerIdentity.js';
import { EmptyArt } from './CozyTable.jsx';

export function SegmentedControl({ options, value, onChange, ariaLabel, role = 'tablist' }) {
  const isRadio = role === 'radiogroup';
  const handleKeyDown = (event, index) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length;
    onChange(options[nextIndex].value);
    event.currentTarget.parentElement?.children[nextIndex]?.focus();
  };
  return (
    <div className="dv-segmented" role={role} aria-label={ariaLabel}>
      {options.map((option, index) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role={isRadio ? 'radio' : 'tab'}
            {...(isRadio ? { 'aria-checked': active } : { 'aria-selected': active })}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function Switch({ checked, onChange, label, disabled = false }) {
  return (
    <button
      type="button"
      role="switch"
      className="dv-switch"
      aria-checked={Boolean(checked)}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function Stepper({ value, onChange, label, min = 0, max = 99, large = false }) {
  return (
    <div className={`dv-stepper ${large ? 'dv-stepper-lg' : ''}`} role="group" aria-label={label}>
      <button type="button" aria-label={`Lower ${label}`} disabled={value <= min} onClick={() => onChange(value - 1)}>
        <Minus size={18} strokeWidth={2.5} />
      </button>
      <output className="dv-num">{value}</output>
      <button type="button" aria-label={`Raise ${label}`} disabled={value >= max} onClick={() => onChange(value + 1)}>
        <Plus size={18} strokeWidth={2.5} />
      </button>
    </div>
  );
}

export function BottomSheet({ open, onClose, title, subtitle, children }) {
  const sheetRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement;
    document.body.style.overflow = 'hidden';
    if (!sheetRef.current?.contains(document.activeElement)) sheetRef.current?.focus();
    const onKeyDown = (event) => {
      const sheets = document.querySelectorAll('.dv-sheet');
      if (event.key === 'Escape' && sheets[sheets.length - 1] === sheetRef.current) onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
      previousFocus?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="dv-backdrop"
      role="presentation"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div ref={sheetRef} tabIndex={-1} className="dv-sheet" role="dialog" aria-modal="true" aria-label={title} style={{ outline: 'none' }}>
        <div className="dv-sheet-head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p className="dv-note">{subtitle}</p>}
          </div>
          <button type="button" aria-label="Close" className="dv-icon-btn dv-icon-btn-end" onClick={onClose}>
            <X size={22} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({ open, title, message, confirmLabel, destructive = false, busy = false, onConfirm, onCancel }) {
  return (
    <BottomSheet open={open} onClose={onCancel} title={title}>
      <p className="dv-note">{message}</p>
      <div className="dv-pair" style={{ marginTop: 24 }}>
        <button type="button" className="dv-btn" disabled={busy} onClick={onCancel}>Cancel</button>
        <button
          type="button"
          className={`dv-btn ${destructive ? 'dv-btn-danger-solid' : 'dv-btn-primary'}`}
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? 'Working…' : confirmLabel}
        </button>
      </div>
    </BottomSheet>
  );
}

export function PlayerAvatar({ id, name, url = null, size = 40 }) {
  const image = credentialImage(url);
  if (image) {
    return <img src={image} alt="" width={size} height={size} loading="lazy" className="dv-avatar" style={{ width: size, height: size }} />;
  }
  const { hue, pips } = avatarIdentity({ user_id: id, display_name: name });
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" width={size} height={size} className="dv-avatar" style={{ background: `hsl(${hue} 34% 38%)` }}>
      {pipPositions[pips].map(([cx, cy]) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2.1" fill="#FFFFFF" />)}
    </svg>
  );
}

export function AvatarPair({ players, size = 28 }) {
  return (
    <span className="dv-avatars">
      {players.map((player) => (
        <PlayerAvatar key={player.user_id} id={player.user_id} name={player.display_name} url={player.avatar_url} size={size} />
      ))}
    </span>
  );
}

export function LoadingSkeleton({ rows = 3 }) {
  return (
    <div className="dv-list dv-skeleton" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, index) => <div key={index} />)}
    </div>
  );
}

export function ErrorBanner({ error, onRetry, title = 'That didn’t work' }) {
  if (!error) return null;
  return (
    <div role="alert" className="dv-alert">
      <div>
        <strong>{title}</strong>
        <p>{typeof error === 'string' ? error : error.message || 'Try again.'}</p>
      </div>
      {onRetry && <button type="button" className="dv-btn dv-btn-sm" onClick={onRetry}>Retry</button>}
    </div>
  );
}

export function Empty({ title, message, action = null }) {
  return (
    <div className="dv-empty">
      <EmptyArt />
      <h3>{title}</h3>
      {message && <p>{message}</p>}
      {action}
    </div>
  );
}

export function QueryState({ query, rows = 4, isEmpty, empty, errorTitle, children }) {
  const hasData = query.data !== null && query.data !== undefined;
  return (
    <>
      <ErrorBanner error={query.error} title={errorTitle} onRetry={query.reload} />
      {!hasData && query.loading && <LoadingSkeleton rows={rows} />}
      {hasData && (isEmpty ? empty : children)}
    </>
  );
}
