import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useVodShortcuts } from './useVodShortcuts.js';

const h = React.createElement;

function Harness(props) {
  useVodShortcuts(props);
  return h(
    'div',
    null,
    h('div', { 'data-testid': 'outside' }, 'Outside area'),
    h(
      'section',
      { 'data-testid': 'theater' },
      h('button', { type: 'button' }, 'Action'),
      h('a', { href: '#top' }, 'Link'),
      h('input', { 'aria-label': 'Text input' }),
      h('textarea', { 'aria-label': 'Notes' }),
      h('select', { 'aria-label': 'Pick' }, h('option', { value: 'a' }, 'A')),
      h('div', { role: 'dialog', 'data-testid': 'dialog' }, h('span', null, 'Dialog body')),
      h('div', { role: 'tablist' }, h('button', { type: 'button', role: 'tab' }, 'Tab')),
    ),
  );
}

function makeHandlers() {
  return {
    onTogglePlay: vi.fn(),
    onSeekBy: vi.fn(),
    onSeekPercent: vi.fn(),
    onToggleMute: vi.fn(),
    onAdjustVolume: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onStepSpeed: vi.fn(),
    onStepChapter: vi.fn(),
    onNextVideo: vi.fn(),
    onPrevVideo: vi.fn(),
    onToggleTheaterMode: vi.fn(),
    onToggleCaptions: vi.fn(),
    onAddBookmark: vi.fn(),
    onToggleShortcutsHelp: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
});

describe('useVodShortcuts', () => {
  it('attaches window-scoped listeners so keys work on window, body, outside elements, and bubbling theater elements', () => {
    const handlers = makeHandlers();
    render(h(Harness, { enabled: true, isPlaying: true, ...handlers }));

    fireEvent.keyDown(window, { key: 'k' });
    fireEvent.keyDown(document.body, { key: ' ' });
    fireEvent.keyDown(screen.getByTestId('outside'), { key: 'j' });
    fireEvent.keyDown(screen.getByTestId('theater'), { key: 'l' });
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'm' });
    fireEvent.keyDown(window, { key: 'f' });

    expect(handlers.onTogglePlay).toHaveBeenCalledTimes(2);
    expect(handlers.onSeekBy).toHaveBeenNthCalledWith(1, -10);
    expect(handlers.onSeekBy).toHaveBeenNthCalledWith(2, 10);
    expect(handlers.onSeekBy).toHaveBeenNthCalledWith(3, -10);
    expect(handlers.onSeekBy).toHaveBeenNthCalledWith(4, 10);
    expect(handlers.onToggleMute).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleFullscreen).toHaveBeenCalledTimes(1);
  });

  it('supports extended shortcuts for speed, chapters, videos, cinema mode, captions, bookmarks, and help', () => {
    const handlers = makeHandlers();
    render(h(Harness, { enabled: true, isPlaying: true, ...handlers }));

    fireEvent.keyDown(window, { key: '<', shiftKey: true });
    fireEvent.keyDown(window, { key: '>', shiftKey: true });
    fireEvent.keyDown(window, { key: '[' });
    fireEvent.keyDown(window, { key: ']' });
    fireEvent.keyDown(window, { key: 'N', shiftKey: true });
    fireEvent.keyDown(window, { key: 'P', shiftKey: true });
    fireEvent.keyDown(window, { key: 'n' });
    fireEvent.keyDown(window, { key: 'p' });
    fireEvent.keyDown(window, { key: 't' });
    fireEvent.keyDown(window, { key: 'c' });
    fireEvent.keyDown(window, { key: 'b' });
    fireEvent.keyDown(window, { key: '?', shiftKey: true });

    expect(handlers.onStepSpeed).toHaveBeenNthCalledWith(1, -1);
    expect(handlers.onStepSpeed).toHaveBeenNthCalledWith(2, 1);
    expect(handlers.onStepChapter).toHaveBeenNthCalledWith(1, -1);
    expect(handlers.onStepChapter).toHaveBeenNthCalledWith(2, 1);
    expect(handlers.onNextVideo).toHaveBeenCalledTimes(1);
    expect(handlers.onPrevVideo).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleTheaterMode).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleCaptions).toHaveBeenCalledTimes(1);
    expect(handlers.onAddBookmark).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleShortcutsHelp).toHaveBeenCalledTimes(1);
  });

  it('only fires 0-9 percent seek and ArrowUp/ArrowDown volume when isPlaying is true', () => {
    const handlers = makeHandlers();
    const { rerender } = render(h(Harness, { enabled: true, isPlaying: false, ...handlers }));

    fireEvent.keyDown(window, { key: '0' });
    fireEvent.keyDown(window, { key: '5' });
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });

    expect(handlers.onSeekPercent).not.toHaveBeenCalled();
    expect(handlers.onAdjustVolume).not.toHaveBeenCalled();

    rerender(h(Harness, { enabled: true, isPlaying: true, ...handlers }));

    fireEvent.keyDown(window, { key: '0' });
    fireEvent.keyDown(window, { key: '5' });
    fireEvent.keyDown(window, { key: '9' });
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });

    expect(handlers.onSeekPercent).toHaveBeenNthCalledWith(1, 0);
    expect(handlers.onSeekPercent).toHaveBeenNthCalledWith(2, 0.5);
    expect(handlers.onSeekPercent).toHaveBeenNthCalledWith(3, 0.9);
    expect(handlers.onAdjustVolume).toHaveBeenNthCalledWith(1, 0.1);
    expect(handlers.onAdjustVolume).toHaveBeenNthCalledWith(2, -0.1);
  });

  it('ignores inputs, dialogs, tablists, modifiers, Space on buttons/links, and disabled state', () => {
    const handlers = makeHandlers();
    const { rerender } = render(h(Harness, { enabled: true, isPlaying: true, ...handlers }));

    fireEvent.keyDown(screen.getByLabelText('Text input'), { key: 'k' });
    fireEvent.keyDown(screen.getByLabelText('Notes'), { key: 'b' });
    fireEvent.keyDown(screen.getByLabelText('Pick'), { key: 'm' });
    fireEvent.keyDown(screen.getByTestId('dialog'), { key: 'k' });
    fireEvent.keyDown(screen.getByRole('tab'), { key: 'ArrowRight' });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Action' }), { key: ' ' });
    fireEvent.keyDown(screen.getByRole('link', { name: 'Link' }), { key: ' ' });
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    fireEvent.keyDown(window, { key: 'k', altKey: true });

    expect(handlers.onTogglePlay).not.toHaveBeenCalled();
    expect(handlers.onAddBookmark).not.toHaveBeenCalled();
    expect(handlers.onToggleMute).not.toHaveBeenCalled();
    expect(handlers.onSeekBy).not.toHaveBeenCalled();

    rerender(h(Harness, { enabled: false, isPlaying: true, ...handlers }));
    fireEvent.keyDown(window, { key: 'k' });
    expect(handlers.onTogglePlay).not.toHaveBeenCalled();
  });
});
