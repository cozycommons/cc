import React from 'react';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Toggle } from '@/components/ui/toggle';
import {
  Check,
  Copy,
  Download,
  PictureInPicture2,
  Pin,
  Share2,
} from 'lucide-react';
import { formatBytes } from '../fridgeContent.js';
import { SPEED_OPTIONS } from './vodResume.js';

export default function VodToolbar({
  member,
  speed,
  onSpeedChange,
  onSeekBy,
  canPip,
  onPip,
  copied,
  onCopyMoment,
  canPin,
  pinned,
  pinBusy,
  onTogglePin,
  downloadHref,
  onThawForDownload,
  downloadBusy,
  onShare,
}) {
  const isHot = member.state === 'hot';
  const isCold = member.state === 'cold';
  const pct = member.state === 'filling' && member.size > 0
    ? Math.min(99, Math.floor((member.bytes_ready / member.size) * 100))
    : null;
  const sizeLabel = formatBytes(member.size);

  return (
    <div className="fridge-toolbar">
      {isHot && downloadHref ? (
        <a href={downloadHref} target="_blank" rel="noopener noreferrer" className="fridge-pill">
          <Download aria-hidden="true" />
          Download {sizeLabel}
        </a>
      ) : isCold ? (
        <Button type="button" variant="ghost" className="fridge-pill" disabled={downloadBusy} onClick={onThawForDownload}>
          <Download aria-hidden="true" />
          Thaw to download ({sizeLabel})
        </Button>
      ) : (
        <Button type="button" variant="ghost" className="fridge-pill" disabled>
          <Download aria-hidden="true" />
          {pct !== null ? `Download ready after thawing (${pct}%)` : 'Download ready after thawing'}
        </Button>
      )}

      {canPin && (
        <Toggle
          className="fridge-pill"
          pressed={Boolean(pinned)}
          disabled={pinBusy}
          aria-label="Keep in hot cache"
          onPressedChange={() => onTogglePin()}
        >
          <Pin fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
          {pinned ? 'Pinned' : 'Keep'}
        </Toggle>
      )}

      {onShare && (
        <Button type="button" variant="ghost" className="fridge-pill" onClick={onShare}>
          <Share2 aria-hidden="true" />
          Share
        </Button>
      )}

      <Button type="button" variant="ghost" className="fridge-pill" onClick={onCopyMoment}>
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy moment'}
      </Button>

      <Select value={String(speed)} onValueChange={(value) => onSpeedChange(Number(value))}>
        <SelectTrigger className="fridge-pill fridge-speed-trigger" aria-label="Playback speed">
          <SelectValue>{speed}×</SelectValue>
        </SelectTrigger>
        <SelectContent className="fridge-vod-surface fridge-select-content">
          {SPEED_OPTIONS.map((option) => (
            <SelectItem key={option} value={String(option)}>
              {option}×
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <div className="fridge-segment" role="group" aria-label="Skip">
        <Button type="button" variant="ghost" className="fridge-pill" onClick={() => onSeekBy(-10)} aria-label="Back 10 seconds">
          −10s
        </Button>
        <span className="fridge-segment__divider" aria-hidden="true" />
        <Button type="button" variant="ghost" className="fridge-pill" onClick={() => onSeekBy(10)} aria-label="Forward 10 seconds">
          +10s
        </Button>
      </div>

      {canPip && (
        <Button type="button" variant="ghost" className="fridge-pill fridge-pill--icon" onClick={onPip} aria-label="Picture in picture" title="Picture in picture">
          <PictureInPicture2 aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
