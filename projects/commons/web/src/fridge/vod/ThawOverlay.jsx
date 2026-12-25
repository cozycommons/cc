import React from 'react';
import {
  Progress,
  ProgressIndicator,
  ProgressTrack,
} from '@/components/ui/progress';
import { Toggle } from '@/components/ui/toggle';
import { Pin } from 'lucide-react';
import { formatBytes } from '../fridgeContent.js';

export default function ThawOverlay({ member, etaText, canPin, pinned, pinBusy, onTogglePin }) {
  const isFilling = member.state === 'filling' && member.size > 0;
  const hasBytes = isFilling && member.bytes_ready > 0;
  const pct = isFilling ? Math.min(99, Math.floor((member.bytes_ready / member.size) * 100)) : null;

  const statusHeadline = member.state === 'queued' || member.state === 'cold'
    ? 'Thawing from your freezer: Queued. Retrying every few seconds.'
    : hasBytes
      ? `Thawing from your freezer · ${pct}%. Retrying every few seconds.`
      : 'Thawing from your freezer. Retrying every few seconds.';

  return (
    <div className="fridge-stage__scrim">
      <p role="status">{statusHeadline}</p>
      <div className="fridge-thaw-progress">
        <Progress value={pct} aria-label="Thawing progress">
          <ProgressTrack className="fridge-thaw-progress__track">
            <ProgressIndicator className="fridge-thaw-progress__indicator" />
          </ProgressTrack>
        </Progress>
        <p className="fridge-stage__sub">
          {isFilling
            ? `${formatBytes(member.bytes_ready)} of ${formatBytes(member.size)} · ${pct}%${etaText ? ` · ${etaText}` : ''}`
            : `Waiting for an online machine holding your Drive (${formatBytes(member.size)})`}
        </p>
      </div>
      {canPin && (
        <div className="fridge-stage__actions">
          <Toggle
            variant="ghost"
            pressed={Boolean(pinned)}
            disabled={pinBusy}
            aria-label="Keep in hot cache"
            className="fridge-pill"
            onPressedChange={() => onTogglePin?.()}
          >
            <Pin fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
            {pinned ? 'Pinned in hot cache' : 'Keep in hot cache'}
          </Toggle>
        </div>
      )}
    </div>
  );
}
