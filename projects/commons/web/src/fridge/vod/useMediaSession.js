import { useCallback, useEffect, useRef } from 'react';

const POSITION_THROTTLE_MS = 1000;
const ACTIONS = [
  'play',
  'pause',
  'seekbackward',
  'seekforward',
  'seekto',
  'previoustrack',
  'nexttrack',
];

function safeSetHandler(session, action, handler) {
  try {
    session.setActionHandler(action, handler);
  } catch {
    // Unsupported Media Session action in this browser.
  }
}

export function useMediaSession({
  enabled,
  title,
  artist,
  album,
  artworkUrl,
  playbackState = 'none',
  duration = 0,
  playbackRate = 1,
  onPlay,
  onPause,
  onSeekBy,
  onSeekTo,
  onPrevTrack,
  onNextTrack,
  hasPrevTrack = false,
  hasNextTrack = false,
}) {
  const callbacksRef = useRef({
    onPlay,
    onPause,
    onSeekBy,
    onSeekTo,
    onPrevTrack,
    onNextTrack,
  });
  callbacksRef.current = {
    onPlay,
    onPause,
    onSeekBy,
    onSeekTo,
    onPrevTrack,
    onNextTrack,
  };

  const lastPositionUpdateRef = useRef(0);
  const lastRateRef = useRef(playbackRate);
  const lastDurationRef = useRef(duration);

  const updatePosition = useCallback((position, durationOverride, rateOverride, { force = false } = {}) => {
    if (!enabled) return;
    if (typeof navigator === 'undefined' || !navigator.mediaSession?.setPositionState) return;
    const dur = Number.isFinite(durationOverride) ? durationOverride : lastDurationRef.current;
    const rate = Number.isFinite(rateOverride) && rateOverride > 0 ? rateOverride : (lastRateRef.current || 1);
    if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(position)) return;

    const now = Date.now();
    if (!force && now - lastPositionUpdateRef.current < POSITION_THROTTLE_MS) return;
    lastPositionUpdateRef.current = now;
    lastDurationRef.current = dur;
    lastRateRef.current = rate;

    const clamped = Math.max(0, Math.min(position, dur));
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: rate,
        position: clamped,
      });
    } catch {
      // Some browsers reject position state updates during state transitions.
    }
  }, [enabled]);

  useEffect(() => {
    lastRateRef.current = playbackRate;
    lastDurationRef.current = duration;
  }, [playbackRate, duration]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return undefined;
    const session = navigator.mediaSession;
    if (!enabled) {
      try { session.playbackState = 'none'; } catch {}
      try { session.metadata = null; } catch {}
      return undefined;
    }

    if (typeof window !== 'undefined' && typeof window.MediaMetadata === 'function') {
      const init = {
        title: title || '',
        artist: artist || '',
        album: album || '',
      };
      if (artworkUrl && typeof artworkUrl === 'string') {
        init.artwork = [{ src: artworkUrl }];
      }
      try {
        session.metadata = new window.MediaMetadata(init);
      } catch {
        // Ignore browsers with strict MediaMetadata validation.
      }
    }
    return undefined;
  }, [enabled, title, artist, album, artworkUrl]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return;
    if (!enabled) return;
    try {
      navigator.mediaSession.playbackState = playbackState;
    } catch {
      // Ignore unsupported playbackState assignments.
    }
  }, [enabled, playbackState]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return undefined;
    const session = navigator.mediaSession;
    if (!enabled) {
      for (const action of ACTIONS) safeSetHandler(session, action, null);
      return undefined;
    }

    safeSetHandler(session, 'play', () => callbacksRef.current.onPlay?.());
    safeSetHandler(session, 'pause', () => callbacksRef.current.onPause?.());
    safeSetHandler(session, 'seekbackward', (details) => {
      const offset = Number.isFinite(details?.seekOffset) && details.seekOffset > 0 ? details.seekOffset : 10;
      callbacksRef.current.onSeekBy?.(-offset);
    });
    safeSetHandler(session, 'seekforward', (details) => {
      const offset = Number.isFinite(details?.seekOffset) && details.seekOffset > 0 ? details.seekOffset : 10;
      callbacksRef.current.onSeekBy?.(offset);
    });
    safeSetHandler(session, 'seekto', (details) => {
      if (Number.isFinite(details?.seekTime)) {
        callbacksRef.current.onSeekTo?.(details.seekTime);
      }
    });
    safeSetHandler(
      session,
      'previoustrack',
      hasPrevTrack ? () => callbacksRef.current.onPrevTrack?.() : null,
    );
    safeSetHandler(
      session,
      'nexttrack',
      hasNextTrack ? () => callbacksRef.current.onNextTrack?.() : null,
    );

    return () => {
      for (const action of ACTIONS) safeSetHandler(session, action, null);
    };
  }, [enabled, hasPrevTrack, hasNextTrack]);

  useEffect(() => () => {
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return;
    const session = navigator.mediaSession;
    for (const action of ACTIONS) safeSetHandler(session, action, null);
    try { session.metadata = null; } catch {}
    try { session.playbackState = 'none'; } catch {}
  }, []);

  return { updatePosition };
}
