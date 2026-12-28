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
  Bookmark,
  Captions,
  Check,
  Copy,
  Download,
  ListPlus,
  PictureInPicture2,
  Pin,
  RectangleHorizontal,
  Share2,
} from 'lucide-react';
import { formatBytes } from '../fridgeContent.js';
import { SPEED_OPTIONS } from './vodResume.js';

const OFF_VALUE = '__off__';

const VodToolbar = React.memo(function VodToolbar({
  member,
  speed,
  onSpeedChange,
  onSeekBy,
  canPip,
  onPip,
  copied,
  onCopyMoment,
  onAddBookmark,
  subtitleTracks = [],
  activeSubtitlePath = '',
  onSelectSubtitle,
  hasMultipleVideos = false,
  autoplay = true,
  onAutoplayChange,
  inWatchlist = false,
  onToggleWatchlist,
  theaterMode = false,
  onToggleTheaterMode,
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
  const activeTrack = subtitleTracks.find((tr) => tr.path === activeSubtitlePath) || null;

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

      {onToggleWatchlist && (
        <Toggle
          className="fridge-pill"
          pressed={Boolean(inWatchlist)}
          aria-label={inWatchlist ? 'Remove from My List' : 'Add to My List'}
          onPressedChange={() => onToggleWatchlist()}
        >
          {inWatchlist ? <Check aria-hidden="true" /> : <ListPlus aria-hidden="true" />}
          My List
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

      {onAddBookmark && (
        <Button
          type="button"
          variant="ghost"
          className="fridge-pill"
          aria-label="Save moment"
          title="Save moment (B)"
          onClick={onAddBookmark}
        >
          <Bookmark aria-hidden="true" />
          Save
        </Button>
      )}

      {subtitleTracks.length === 1 && onSelectSubtitle && (
        <Toggle
          className="fridge-pill"
          pressed={Boolean(activeSubtitlePath)}
          aria-label="Subtitles"
          title="Subtitles (C)"
          onPressedChange={(pressed) => onSelectSubtitle(pressed ? subtitleTracks[0].path : '')}
        >
          <Captions aria-hidden="true" />
          CC
        </Toggle>
      )}

      {subtitleTracks.length > 1 && onSelectSubtitle && (
        <Select
          value={activeSubtitlePath || OFF_VALUE}
          onValueChange={(value) => onSelectSubtitle(value === OFF_VALUE ? '' : value)}
        >
          <SelectTrigger className="fridge-pill fridge-speed-trigger" aria-label="Subtitles">
            <Captions aria-hidden="true" />
            <SelectValue>{activeTrack ? activeTrack.label : 'CC'}</SelectValue>
          </SelectTrigger>
          <SelectContent className="fridge-vod-surface fridge-select-content">
            <SelectItem value={OFF_VALUE}>Off</SelectItem>
            {subtitleTracks.map((track) => (
              <SelectItem key={track.path} value={track.path}>
                {track.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {hasMultipleVideos && onAutoplayChange && (
        <Toggle
          className="fridge-pill"
          pressed={Boolean(autoplay)}
          aria-label="Autoplay next video"
          onPressedChange={(pressed) => onAutoplayChange(pressed)}
        >
          Autoplay
        </Toggle>
      )}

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

      {onToggleTheaterMode && (
        <Toggle
          className="fridge-pill fridge-pill--icon"
          pressed={Boolean(theaterMode)}
          aria-label="Cinema mode"
          title="Cinema mode (T)"
          onPressedChange={() => onToggleTheaterMode()}
        >
          <RectangleHorizontal aria-hidden="true" />
        </Toggle>
      )}

      {canPip && (
        <Button type="button" variant="ghost" className="fridge-pill fridge-pill--icon" onClick={onPip} aria-label="Picture in picture" title="Picture in picture">
          <PictureInPicture2 aria-hidden="true" />
        </Button>
      )}
    </div>
  );
});

export default VodToolbar;
