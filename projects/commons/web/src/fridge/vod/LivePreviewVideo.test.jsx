import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LivePreviewVideo from './LivePreviewVideo.jsx';
import {
  LIVE_PREVIEW_KEY,
  readLivePreviewPref,
  saveLivePreviewPref,
  useLivePreviewPref,
} from './vodLivePreview.js';

const BASE = 'https://api.example.test/fridge/c/T0k3n_-/';

function mockMatchMedia(reduced) {
  return vi.fn().mockImplementation((query) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reduced : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

beforeEach(() => {
  window.localStorage.clear();
  window.matchMedia = mockMatchMedia(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('vodLivePreview preference store', () => {
  it('defaults to enabled, persists toggles, and handles corrupt values safely', () => {
    expect(readLivePreviewPref()).toBe(true);

    saveLivePreviewPref(false);
    expect(window.localStorage.getItem(LIVE_PREVIEW_KEY)).toBe('0');
    expect(readLivePreviewPref()).toBe(false);

    window.localStorage.setItem(LIVE_PREVIEW_KEY, 'false');
    expect(readLivePreviewPref()).toBe(false);

    saveLivePreviewPref(true);
    expect(window.localStorage.getItem(LIVE_PREVIEW_KEY)).toBe('1');
    expect(readLivePreviewPref()).toBe(true);

    window.localStorage.setItem(LIVE_PREVIEW_KEY, 'not-a-valid-flag');
    expect(readLivePreviewPref()).toBe(true);
  });

  it('survives blocked localStorage without throwing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });

    expect(readLivePreviewPref()).toBe(true);
    expect(() => saveLivePreviewPref(false)).not.toThrow();
  });

  it('syncs hook state across toggle, setEnabled, and storage events', () => {
    let api;
    function Probe() {
      api = useLivePreviewPref();
      return <span data-enabled={String(api.enabled)} />;
    }

    const { container } = render(<Probe />);
    expect(container.querySelector('span')).toHaveAttribute('data-enabled', 'true');

    act(() => { api.toggle(); });
    expect(container.querySelector('span')).toHaveAttribute('data-enabled', 'false');
    expect(window.localStorage.getItem(LIVE_PREVIEW_KEY)).toBe('0');

    act(() => { api.setEnabled(true); });
    expect(container.querySelector('span')).toHaveAttribute('data-enabled', 'true');
    expect(window.localStorage.getItem(LIVE_PREVIEW_KEY)).toBe('1');

    window.localStorage.setItem(LIVE_PREVIEW_KEY, '0');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: LIVE_PREVIEW_KEY, newValue: '0' }));
    });
    expect(container.querySelector('span')).toHaveAttribute('data-enabled', 'false');
  });
});

describe('LivePreviewVideo', () => {
  it('never fetches a ticket or renders <video> when isHot is false', async () => {
    vi.useFakeTimers();
    const ticket = vi.fn().mockResolvedValue(BASE);

    const { container } = render(
      <LivePreviewVideo
        active
        isHot={false}
        libraryId="LIB1"
        memberPath="clip.mp4"
        ticket={ticket}
        dwellMs={300}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    expect(ticket).not.toHaveBeenCalled();
    expect(container.querySelector('video')).toBeNull();
  });

  it('never fetches a ticket when active is false or when prefers-reduced-motion is reduce', async () => {
    vi.useFakeTimers();
    const ticket = vi.fn().mockResolvedValue(BASE);

    const { container } = render(
      <LivePreviewVideo
        active={false}
        isHot
        libraryId="LIB1"
        memberPath="clip.mp4"
        ticket={ticket}
        dwellMs={300}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(ticket).not.toHaveBeenCalled();
    expect(container.querySelector('video')).toBeNull();

    cleanup();
    window.matchMedia = mockMatchMedia(true);

    const reduced = render(
      <LivePreviewVideo
        active
        isHot
        libraryId="LIB1"
        memberPath="clip.mp4"
        ticket={ticket}
        dwellMs={300}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(ticket).not.toHaveBeenCalled();
    expect(reduced.container.querySelector('video')).toBeNull();

    reduced.rerender(
      <LivePreviewVideo
        active
        isHot
        libraryId="LIB1"
        memberPath="clip.mp4"
        ticket={ticket}
        dwellMs={300}
      />,
    );
    expect(ticket).not.toHaveBeenCalled();
  });

  it('cancels the dwell timer if deactivated before dwellMs elapses', async () => {
    vi.useFakeTimers();
    const ticket = vi.fn().mockResolvedValue(BASE);

    const { container, rerender } = render(
      <LivePreviewVideo
        active
        isHot
        libraryId="LIB1"
        memberPath="clip.mp4"
        ticket={ticket}
        dwellMs={700}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(ticket).not.toHaveBeenCalled();

    rerender(
      <LivePreviewVideo
        active={false}
        isHot
        libraryId="LIB1"
        memberPath="clip.mp4"
        ticket={ticket}
        dwellMs={700}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(ticket).not.toHaveBeenCalled();
    expect(container.querySelector('video')).toBeNull();
  });

  it('waits dwellMs, mounts muted looping inline <video> without crossOrigin, seeks, marks ready, and cleans up on unmount', async () => {
    vi.useFakeTimers();
    const ticket = vi.fn().mockResolvedValue(BASE);
    const onReady = vi.fn();

    const { container, unmount } = render(
      <LivePreviewVideo
        active
        isHot
        libraryId="LIB1"
        memberPath="shows/ep 1.mp4"
        ticket={ticket}
        dwellMs={700}
        className="custom-preview"
        onReady={onReady}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(650);
    });
    expect(ticket).not.toHaveBeenCalled();
    expect(container.querySelector('video')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
    });

    expect(ticket).toHaveBeenCalledTimes(1);
    expect(ticket).toHaveBeenCalledWith('LIB1');

    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    expect(video).toHaveClass('fridge-preview__video', 'custom-preview');
    expect(video).toHaveAttribute('src', `${BASE}shows/ep%201.mp4`);
    expect(video).toHaveAttribute('playsinline');
    expect(video).toHaveAttribute('loop');
    expect(video).toHaveAttribute('preload', 'metadata');
    expect(video).toHaveAttribute('aria-hidden', 'true');
    expect(video).toHaveAttribute('tabindex', '-1');
    expect(video).toHaveAttribute('data-ready', 'false');
    expect(video).not.toHaveAttribute('crossorigin');
    expect(video.muted).toBe(true);

    // Seek gently to ~12% (capped at 120s) when startTime=0 and duration > 60
    Object.defineProperty(video, 'duration', { value: 600, configurable: true });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(72);

    // Marks ready on canplay
    fireEvent.canPlay(video);
    expect(video).toHaveAttribute('data-ready', 'true');
    expect(onReady).toHaveBeenCalledWith(true);

    // Unmount pauses, removes src, calls load, and reports onReady(false)
    const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {});
    const loadSpy = vi.spyOn(video, 'load').mockImplementation(() => {});
    unmount();

    expect(pauseSpy).toHaveBeenCalled();
    expect(loadSpy).toHaveBeenCalled();
    expect(video.hasAttribute('src')).toBe(false);
    expect(onReady).toHaveBeenLastCalledWith(false);
  });

  it('pauses when scrolled offscreen or tab hidden, resumes when visible, and hides cleanly on error', async () => {
    vi.useFakeTimers();
    const ticket = vi.fn().mockResolvedValue(BASE);
    const onReady = vi.fn();

    let ioCallback = null;
    const disconnectSpy = vi.fn();
    const observeSpy = vi.fn();
    const origIO = window.IntersectionObserver;
    window.IntersectionObserver = class MockIntersectionObserver {
      constructor(cb) { ioCallback = cb; }
      observe = observeSpy;
      disconnect = disconnectSpy;
    };

    try {
      const { container } = render(
        <LivePreviewVideo
          active
          isHot
          libraryId="LIB1"
          memberPath="clip.mp4"
          ticket={ticket}
          startTime={45}
          dwellMs={100}
          onReady={onReady}
        />,
      );

      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });

      const video = container.querySelector('video');
      expect(video).not.toBeNull();
      expect(observeSpy).toHaveBeenCalledWith(video);

      Object.defineProperty(video, 'duration', { value: 100, configurable: true });
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(45);

      const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {});
      const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);
      const loadSpy = vi.spyOn(video, 'load').mockImplementation(() => {});

      // Scrolled offscreen -> pause
      act(() => { ioCallback?.([{ isIntersecting: false }]); });
      expect(pauseSpy).toHaveBeenCalledTimes(1);

      // Scrolled back onscreen -> play
      act(() => { ioCallback?.([{ isIntersecting: true }]); });
      expect(playSpy).toHaveBeenCalledTimes(1);

      // Tab hidden -> pause
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      expect(pauseSpy).toHaveBeenCalledTimes(2);

      // Tab visible again -> play
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      expect(playSpy).toHaveBeenCalledTimes(2);

      // Error hides video cleanly and calls onReady(false)
      fireEvent.error(video);
      expect(container.querySelector('video')).toBeNull();
      expect(onReady).toHaveBeenLastCalledWith(false);
      expect(loadSpy).toHaveBeenCalled();
      expect(disconnectSpy).toHaveBeenCalled();
    } finally {
      window.IntersectionObserver = origIO;
    }
  });
});
