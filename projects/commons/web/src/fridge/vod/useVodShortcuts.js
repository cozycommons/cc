import { useEffect, useRef } from 'react';

const IGNORE_TARGET_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="listbox"], [role="tablist"]';
const SPACE_IGNORE_SELECTOR = 'button, a, summary';
const DIGIT_RE = /^[0-9]$/;

export function useVodShortcuts({
  enabled,
  isPlaying = false,
  onTogglePlay,
  onSeekBy,
  onSeekPercent,
  onToggleMute,
  onAdjustVolume,
  onToggleFullscreen,
  onStepSpeed,
  onStepChapter,
  onNextVideo,
  onPrevVideo,
  onToggleTheaterMode,
  onToggleCaptions,
  onAddBookmark,
  onToggleShortcutsHelp,
}) {
  const optsRef = useRef({
    isPlaying,
    onTogglePlay,
    onSeekBy,
    onSeekPercent,
    onToggleMute,
    onAdjustVolume,
    onToggleFullscreen,
    onStepSpeed,
    onStepChapter,
    onNextVideo,
    onPrevVideo,
    onToggleTheaterMode,
    onToggleCaptions,
    onAddBookmark,
    onToggleShortcutsHelp,
  });
  optsRef.current = {
    isPlaying,
    onTogglePlay,
    onSeekBy,
    onSeekPercent,
    onToggleMute,
    onAdjustVolume,
    onToggleFullscreen,
    onStepSpeed,
    onStepChapter,
    onNextVideo,
    onPrevVideo,
    onToggleTheaterMode,
    onToggleCaptions,
    onAddBookmark,
    onToggleShortcutsHelp,
  };

  useEffect(() => {
    if (!enabled) return undefined;

    const handleKeyDown = (event) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target && typeof target.closest === 'function') {
        if (target.closest(IGNORE_TARGET_SELECTOR)) return;
        if (event.key === ' ' && target.closest(SPACE_IGNORE_SELECTOR)) return;
      }

      const opts = optsRef.current;
      const key = event.key;

      if (key === ' ' || key === 'k' || key === 'K') {
        event.preventDefault();
        opts.onTogglePlay?.();
      } else if (key === 'j' || key === 'J' || key === 'ArrowLeft') {
        event.preventDefault();
        opts.onSeekBy?.(-10);
      } else if (key === 'l' || key === 'L' || key === 'ArrowRight') {
        event.preventDefault();
        opts.onSeekBy?.(10);
      } else if (key === 'm' || key === 'M') {
        event.preventDefault();
        opts.onToggleMute?.();
      } else if (key === 'f' || key === 'F') {
        event.preventDefault();
        opts.onToggleFullscreen?.();
      } else if (DIGIT_RE.test(key) && !event.shiftKey) {
        if (!opts.isPlaying) return;
        event.preventDefault();
        opts.onSeekPercent?.(Number(key) / 10);
      } else if (key === '<') {
        event.preventDefault();
        opts.onStepSpeed?.(-1);
      } else if (key === '>') {
        event.preventDefault();
        opts.onStepSpeed?.(1);
      } else if (key === 'ArrowUp') {
        if (!opts.isPlaying) return;
        event.preventDefault();
        opts.onAdjustVolume?.(0.1);
      } else if (key === 'ArrowDown') {
        if (!opts.isPlaying) return;
        event.preventDefault();
        opts.onAdjustVolume?.(-0.1);
      } else if (key === '[') {
        event.preventDefault();
        opts.onStepChapter?.(-1);
      } else if (key === ']') {
        event.preventDefault();
        opts.onStepChapter?.(1);
      } else if (event.shiftKey && (key === 'N' || key === 'n')) {
        event.preventDefault();
        opts.onNextVideo?.();
      } else if (event.shiftKey && (key === 'P' || key === 'p')) {
        event.preventDefault();
        opts.onPrevVideo?.();
      } else if (key === 't' || key === 'T') {
        event.preventDefault();
        opts.onToggleTheaterMode?.();
      } else if (key === 'c' || key === 'C') {
        event.preventDefault();
        opts.onToggleCaptions?.();
      } else if (key === 'b' || key === 'B') {
        event.preventDefault();
        opts.onAddBookmark?.();
      } else if (key === '?') {
        event.preventDefault();
        opts.onToggleShortcutsHelp?.();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [enabled]);
}
