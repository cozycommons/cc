import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Toggle } from '@/components/ui/toggle';
import { Play, RotateCcw, X } from 'lucide-react';

const COUNTDOWN_SECONDS = 8;
const TICK_MS = 200;
const RING_RADIUS = 20;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function cacheBadgeInfo(member) {
  if (!member) return { label: '', tone: 'cold' };
  if (member.state === 'hot') return { label: 'Ready', tone: 'hot' };
  if (member.state === 'filling') {
    const pct = member.size > 0 && member.bytes_ready > 0
      ? Math.min(99, Math.floor((member.bytes_ready / member.size) * 100))
      : null;
    return { label: pct !== null ? `Thawing ${pct}%` : 'Thawing', tone: 'filling' };
  }
  if (member.state === 'queued') return { label: 'Queued', tone: 'queued' };
  return { label: 'Cold', tone: 'cold' };
}

export default function UpNextOverlay({
  nextVideo,
  nextVideoTitle,
  autoplay = true,
  onAutoplayChange,
  onPlayNext,
  onReplay,
  onCancel,
}) {
  const [remainingMs, setRemainingMs] = useState(COUNTDOWN_SECONDS * 1000);
  const [cancelled, setCancelled] = useState(false);
  const firedRef = useRef(false);
  const onPlayNextRef = useRef(onPlayNext);
  onPlayNextRef.current = onPlayNext;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  const counting = Boolean(autoplay && !cancelled && nextVideo);

  useEffect(() => {
    setRemainingMs(COUNTDOWN_SECONDS * 1000);
    setCancelled(false);
    firedRef.current = false;
  }, [nextVideo?.path]);

  useEffect(() => {
    if (!counting) return undefined;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setRemainingMs((prev) => {
        const next = Math.max(0, prev - TICK_MS);
        if (next === 0 && !firedRef.current) {
          firedRef.current = true;
          queueMicrotask(() => onPlayNextRef.current?.());
        }
        return next;
      });
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [counting]);

  useEffect(() => {
    if (!counting) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setCancelled(true);
        onCancelRef.current?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [counting]);

  const remainingSec = Math.ceil(remainingMs / 1000);
  const progress = remainingMs / (COUNTDOWN_SECONDS * 1000);
  const dashOffset = RING_CIRCUMFERENCE * (1 - progress);
  const badge = cacheBadgeInfo(nextVideo);

  const handleCancel = () => {
    setCancelled(true);
    onCancel?.();
  };

  return (
    <div className="fridge-stage__scrim fridge-upnext" role="region" aria-label="Up next">
      <div className="fridge-upnext__card">
        <div className="fridge-upnext__top">
          {counting && (
            <div className="fridge-upnext__ring" aria-hidden="true">
              <svg viewBox="0 0 48 48" width="48" height="48">
                <circle
                  className="fridge-upnext__ring-track"
                  cx="24"
                  cy="24"
                  r={RING_RADIUS}
                  fill="none"
                  strokeWidth="3"
                />
                <circle
                  className="fridge-upnext__ring-fill"
                  cx="24"
                  cy="24"
                  r={RING_RADIUS}
                  fill="none"
                  strokeWidth="3"
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 24 24)"
                />
              </svg>
              <span className="fridge-upnext__count">{remainingSec}</span>
            </div>
          )}
          <div className="fridge-upnext__meta">
            <p className="fridge-upnext__eyebrow">
              {counting ? `Up next in ${remainingSec}s` : 'Up next'}
            </p>
            <p className="fridge-upnext__title">{nextVideoTitle}</p>
            {badge.label && (
              <span className="fridge-upnext__badge" data-state={badge.tone}>
                {badge.label}
              </span>
            )}
          </div>
        </div>

        <div className="fridge-stage__actions">
          <Button
            type="button"
            className="fridge-pill fridge-pill--primary"
            onClick={() => onPlayNext?.()}
          >
            <Play fill="currentColor" aria-hidden="true" />
            Play now
          </Button>
          {counting && (
            <Button
              type="button"
              variant="ghost"
              className="fridge-pill"
              onClick={handleCancel}
            >
              <X aria-hidden="true" />
              Cancel
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill"
            onClick={() => onReplay?.()}
          >
            <RotateCcw aria-hidden="true" />
            Replay
          </Button>
          {onAutoplayChange && (
            <Toggle
              className="fridge-pill"
              pressed={Boolean(autoplay)}
              aria-label="Autoplay"
              onPressedChange={(pressed) => {
                if (pressed) {
                  setCancelled(false);
                  setRemainingMs(COUNTDOWN_SECONDS * 1000);
                  firedRef.current = false;
                }
                onAutoplayChange(pressed);
              }}
            >
              Autoplay
            </Toggle>
          )}
        </div>
      </div>
    </div>
  );
}
