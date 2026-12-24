import { useCallback } from 'react';

const IGNORE_TARGET_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="listbox"], [role="tablist"]';
const SPACE_IGNORE_SELECTOR = 'button, a, summary';

export function useVodShortcuts({ enabled, onTogglePlay, onSeekBy, onToggleMute, onToggleFullscreen }) {
  return useCallback((event) => {
    if (!enabled || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target && typeof target.closest === 'function') {
      if (target.closest(IGNORE_TARGET_SELECTOR)) return;
      if (event.key === ' ' && target.closest(SPACE_IGNORE_SELECTOR)) return;
    }

    const key = event.key;
    if (key === ' ' || key === 'k' || key === 'K') {
      event.preventDefault();
      onTogglePlay?.();
    } else if (key === 'j' || key === 'J' || key === 'ArrowLeft') {
      event.preventDefault();
      onSeekBy?.(-10);
    } else if (key === 'l' || key === 'L' || key === 'ArrowRight') {
      event.preventDefault();
      onSeekBy?.(10);
    } else if (key === 'm' || key === 'M') {
      event.preventDefault();
      onToggleMute?.();
    } else if (key === 'f' || key === 'F') {
      event.preventDefault();
      onToggleFullscreen?.();
    }
  }, [enabled, onTogglePlay, onSeekBy, onToggleMute, onToggleFullscreen]);
}
