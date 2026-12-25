import React, { useEffect, useRef, useState } from 'react';
import { memberUrl } from '../fridgeContent.js';

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches);
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(prefersReducedMotion);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (!mql) return undefined;
    const update = () => setReduced(Boolean(mql.matches));
    update();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', update);
      return () => mql.removeEventListener('change', update);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(update);
      return () => mql.removeListener(update);
    }
    return undefined;
  }, []);

  return reduced;
}

function releaseVideoElement(el) {
  if (!el) return;
  try {
    el.pause?.();
  } catch {
    // Ignore pause errors on detached elements.
  }
  try {
    el.removeAttribute?.('src');
  } catch {
    // Ignore attribute cleanup errors.
  }
  try {
    el.load?.();
  } catch {
    // Ignore load errors in non-media environments.
  }
}

export default function LivePreviewVideo({
  active = false,
  isHot = false,
  libraryId,
  memberPath,
  ticket,
  startTime = 0,
  dwellMs = 700,
  muted = true,
  className = '',
  onReady,
}) {
  const reducedMotion = useReducedMotion();
  const canRun = Boolean(
    active
    && isHot
    && libraryId
    && memberPath
    && typeof ticket === 'function'
    && !reducedMotion,
  );

  const [src, setSrc] = useState('');
  const [ready, setReady] = useState(false);

  const videoRef = useRef(null);
  const onReadyRef = useRef(onReady);
  const readyRef = useRef(false);
  const seekedRef = useRef(false);

  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  // Dwell timer -> ticket -> memberUrl. Strictly hot-only; never triggers /warm.
  useEffect(() => {
    if (!canRun) return undefined;
    let cancelled = false;
    const delay = Math.max(0, Number.isFinite(Number(dwellMs)) ? Number(dwellMs) : 700);

    const timerId = window.setTimeout(async () => {
      if (cancelled) return;
      try {
        const base = await ticket(libraryId);
        if (cancelled) return;
        const url = memberUrl(base, memberPath);
        if (!url || cancelled) return;
        seekedRef.current = false;
        readyRef.current = false;
        setReady(false);
        setSrc(url);
      } catch {
        if (!cancelled) {
          readyRef.current = false;
          setReady(false);
          setSrc('');
          onReadyRef.current?.(false);
        }
      }
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
      readyRef.current = false;
      seekedRef.current = false;
      setSrc('');
      setReady(false);
      onReadyRef.current?.(false);
    };
  }, [canRun, dwellMs, libraryId, memberPath, ticket]);

  // Sync muted property dynamically for live mute toggles.
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = Boolean(muted);
    }
  }, [muted, src]);

  // Release video element resources cleanly on deactivation, src change, or unmount.
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;
    return () => {
      releaseVideoElement(el);
    };
  }, [canRun, src]);

  // Pause when scrolled offscreen or when the browser tab is hidden; resume when visible again.
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !canRun || !src) return undefined;

    let visibleInViewport = true;

    const syncPlayback = () => {
      const tabHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!visibleInViewport || tabHidden) {
        try {
          el.pause?.();
        } catch {
          // Ignore pause errors in test environments.
        }
      } else {
        try {
          const result = el.play?.();
          if (result && typeof result.catch === 'function') {
            result.catch(() => {});
          }
        } catch {
          // Ignore autoplay rejections.
        }
      }
    };

    let observer = null;
    if (typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function') {
      observer = new window.IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          visibleInViewport = Boolean(entry.isIntersecting);
          syncPlayback();
        },
        { threshold: 0.05 },
      );
      observer.observe(el);
    }

    const onVisibility = () => {
      syncPlayback();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      syncPlayback();
    }

    return () => {
      observer?.disconnect();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [canRun, src]);

  if (!canRun || !src) return null;

  const handleLoadedMetadata = () => {
    const el = videoRef.current;
    if (!el || seekedRef.current) return;
    seekedRef.current = true;
    const duration = el.duration;
    const start = Number(startTime);
    let target = 0;
    if (Number.isFinite(start) && start > 0) {
      target = Number.isFinite(duration) && duration > 0
        ? Math.min(start, Math.max(0, duration - 4))
        : start;
    } else if (Number.isFinite(duration) && duration > 60) {
      target = Math.min(120, Math.floor(duration * 0.12));
    }
    if (target > 0) {
      try {
        el.currentTime = target;
      } catch {
        // Ignore seek failures on non-seekable streams.
      }
    }
  };

  const handleReady = () => {
    if (readyRef.current) return;
    readyRef.current = true;
    setReady(true);
    onReadyRef.current?.(true);
  };

  const handleError = () => {
    readyRef.current = false;
    setReady(false);
    setSrc('');
    onReadyRef.current?.(false);
  };

  return (
    <video
      ref={videoRef}
      className={`fridge-preview__video ${className}`.trim()}
      src={src}
      muted={muted}
      playsInline
      loop
      autoPlay
      preload="metadata"
      data-ready={ready ? 'true' : 'false'}
      aria-hidden="true"
      tabIndex={-1}
      onLoadedMetadata={handleLoadedMetadata}
      onCanPlay={handleReady}
      onPlaying={handleReady}
      onError={handleError}
    />
  );
}
