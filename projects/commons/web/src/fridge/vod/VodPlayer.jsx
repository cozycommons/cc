import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Download, Play, RotateCcw } from 'lucide-react';
import { commonsRequest } from '../../components/commonsIdentity.js';
import { downloadUrl, formatBytes, formatTime, memberUrl, problem } from '../fridgeContent.js';
import PlayerHud from './PlayerHud.jsx';
import ThawOverlay from './ThawOverlay.jsx';
import UpNextOverlay from './UpNextOverlay.jsx';
import { useMediaSession } from './useMediaSession.js';
import { fetchSidecarText } from './useVodMeta.js';
import { capturePoster, wantsPoster } from './vodPosters.js';
import { clearResume, getResume, readPlaybackSpeed, savePlaybackSpeed, saveResume } from './vodResume.js';
import { attachSubtitleTrack, parseVttSubtitles, syncSubtitleModes } from './vodSubtitles.js';
import WideArt from './WideArt.jsx';

const READY = new Set(['filling', 'hot']);
const RETRY_MS = 5000;
const STALL_MS = 120_000;
const PREWARM_RATIO = 0.8;

export function isTimeReachable(targetTime, duration, member) {
  if (!member || member.state === 'hot') return true;
  if (!Number.isFinite(duration) || duration <= 0 || !member.size) return false;
  return targetTime / duration <= (member.bytes_ready || 0) / member.size - 0.02;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return 'less than a min left';
  const mins = Math.ceil(seconds / 60);
  return `about ${mins} min left`;
}

const VodPlayer = React.forwardRef(function VodPlayer({
  item,
  member,
  posterUrl,
  portraitUrl,
  thumbIds,
  canCapture,
  artSeed,
  knownDuration,
  autoStart,
  initialTime,
  ticket,
  refresh,
  nextVideo,
  nextVideoTitle,
  prevVideo = null,
  onPickVideo,
  onPrewarmNext,
  autoplay = true,
  onAutoplayChange,
  subtitleTracks = [],
  activeSubtitlePath = '',
  mediaTitle = '',
  mediaArtist = '',
  mediaAlbum = '',
  onTimeChange,
  onDurationChange,
  onSpeedChange,
  onPhaseChange,
  onResumeChange,
  onAnnounce,
  onDownloadHrefChange,
  onPipAvailableChange,
  canPin,
  pinned,
  pinBusy,
  onTogglePin,
}, ref) {
  const [phase, setPhase] = useState(() => (autoStart ? 'opening' : 'idle'));
  const [playbackState, setPlaybackState] = useState('none');
  const [src, setSrc] = useState('');
  const [corsMode, setCorsMode] = useState(false);
  const [downloadHref, setDownloadHref] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [pendingSeek, setPendingSeek] = useState(null);
  const [resumedAt, setResumedAt] = useState(null);
  const [speed, setSpeed] = useState(() => readPlaybackSpeed());
  const [etaText, setEtaText] = useState('');
  const [userInitiated, setUserInitiated] = useState(Boolean(autoStart));
  const [hudEvent, setHudEvent] = useState(null);

  const videoRef = useRef(null);
  const stageRef = useRef(null);
  const lastTimeRef = useRef(0);
  const lastSaveAtRef = useRef(0);
  const durationRef = useRef(knownDuration || 0);
  const hotErrorsRef = useRef(0);
  const stallRef = useRef({ key: '', at: Date.now() });
  const progressSamplesRef = useRef([]);
  const announcedMilestoneRef = useRef(0);
  const appliedInitialRef = useRef(false);
  const resumeTimerRef = useRef(null);
  const corsFailedRef = useRef(false);
  const canCaptureRef = useRef(canCapture);
  canCaptureRef.current = canCapture;
  const prewarmedKeysRef = useRef(new Set());
  const subtitleCuesRef = useRef(new Map());
  const attachedTracksRef = useRef(new Set());
  const hudSeqRef = useRef(0);

  const ready = READY.has(member.state);

  const onDownloadHrefChangeRef = useRef(onDownloadHrefChange);
  onDownloadHrefChangeRef.current = onDownloadHrefChange;
  const onPipAvailableChangeRef = useRef(onPipAvailableChange);
  onPipAvailableChangeRef.current = onPipAvailableChange;
  const onPrewarmNextRef = useRef(onPrewarmNext);
  onPrewarmNextRef.current = onPrewarmNext;
  const onPhaseChangeRef = useRef(onPhaseChange);
  onPhaseChangeRef.current = onPhaseChange;
  const onResumeChangeRef = useRef(onResumeChange);
  onResumeChangeRef.current = onResumeChange;
  const knownDurationRef = useRef(knownDuration);
  knownDurationRef.current = knownDuration;

  const showHud = useCallback((payload) => {
    if (!payload?.label) return;
    hudSeqRef.current += 1;
    setHudEvent({ id: hudSeqRef.current, ...payload });
  }, []);

  useEffect(() => {
    onPhaseChangeRef.current?.(phase);
  }, [phase]);

  useEffect(() => {
    if (knownDuration && knownDuration > 0 && !durationRef.current) {
      durationRef.current = knownDuration;
    }
  }, [knownDuration]);

  useEffect(() => {
    setPhase(autoStart ? 'opening' : 'idle');
    setPlaybackState('none');
    setUserInitiated(Boolean(autoStart));
    setSrc('');
    setDownloadHref('');
    onDownloadHrefChangeRef.current?.('');
    onPipAvailableChangeRef.current?.(false);
    setAttempt(0);
    setError('');
    setPendingSeek(null);
    setResumedAt(null);
    setEtaText('');
    lastTimeRef.current = 0;
    lastSaveAtRef.current = 0;
    durationRef.current = knownDurationRef.current || 0;
    hotErrorsRef.current = 0;
    stallRef.current = { key: '', at: Date.now() };
    progressSamplesRef.current = [];
    announcedMilestoneRef.current = 0;
    appliedInitialRef.current = false;
    attachedTracksRef.current.clear();
  }, [item.library_id, member.path, autoStart]);

  useEffect(() => {
    attachedTracksRef.current.clear();
  }, [attempt]);

  useEffect(() => {
    if (member.state !== 'hot') return undefined;
    let active = true;
    ticket(item.library_id).then((base) => {
      if (!active) return;
      const dl = downloadUrl(base, member.path) || '';
      setDownloadHref(dl);
      onDownloadHrefChange?.(dl);
    }).catch(() => {});
    return () => { active = false; };
  }, [item.library_id, member.path, member.state, ticket, onDownloadHrefChange]);

  useEffect(() => {
    const key = `${member.state}:${member.bytes_ready || 0}`;
    if (key !== stallRef.current.key) {
      stallRef.current = { key, at: Date.now() };
      if (member.state === 'filling' && member.bytes_ready > 0) {
        const samples = progressSamplesRef.current;
        samples.push({ bytes: member.bytes_ready, at: Date.now() });
        if (samples.length > 6) samples.shift();
        if (samples.length >= 3) {
          const first = samples[0];
          const last = samples[samples.length - 1];
          const dt = (last.at - first.at) / 1000;
          const db = last.bytes - first.bytes;
          if (dt > 0 && db > 0 && member.size > last.bytes) {
            setEtaText(formatEta((member.size - last.bytes) / (db / dt)));
          }
        }
        if (member.size > 0) {
          const pct = Math.floor((member.bytes_ready / member.size) * 100);
          for (const mark of [25, 50, 75]) {
            if (pct >= mark && announcedMilestoneRef.current < mark) {
              announcedMilestoneRef.current = mark;
              onAnnounce?.(`Thawing ${mark} percent.`);
            }
          }
        }
      }
    }
  }, [member.state, member.bytes_ready, member.size, onAnnounce]);

  useEffect(() => {
    if (phase !== 'opening') return undefined;
    let cancelled = false;
    (async () => {
      try {
        const shouldWarm = !ready && member.state === 'cold';
        const ticketPromise = ticket(item.library_id, { fresh: attempt > 0 });
        const warmPromise = shouldWarm
          ? commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/warm`, {
            method: 'POST',
            body: { paths: [member.path] },
          })
          : Promise.resolve(null);
        const [base, warmRes] = await Promise.all([ticketPromise, warmPromise]);
        const url = memberUrl(base, member.path);
        const dl = downloadUrl(base, member.path);
        if (cancelled) return;
        if (!url) {
          setPhase('failed');
          setError('This file has a path the browser cannot open safely.');
          return;
        }
        setCorsMode(Boolean(canCaptureRef.current) && !corsFailedRef.current && wantsPoster(item.library_id, member.path));
        setSrc(url);
        setDownloadHref(dl || '');
        onDownloadHrefChange?.(dl || '');
        const warmedItem = Array.isArray(warmRes?.items)
          ? warmRes.items.find((entry) => entry?.path === member.path)
          : null;
        const readyNow = ready || Boolean(warmedItem && READY.has(warmedItem.state));
        if (shouldWarm) refresh();
        if (!cancelled) {
          if (readyNow) {
            setPhase('playing');
          } else {
            setPhase('thawing');
            onAnnounce?.('Thawing started.');
          }
        }
      } catch (err) {
        if (!cancelled) {
          setPhase('failed');
          setError(problem(err));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [phase, attempt, item.library_id, member.path, member.state, ready, ticket, refresh, onDownloadHrefChange, onAnnounce]);

  useEffect(() => {
    if (phase !== 'thawing' && phase !== 'reconnecting') return undefined;
    const timer = setTimeout(() => {
      if (phase === 'thawing' && Date.now() - stallRef.current.at >= STALL_MS) {
        setPhase('failed');
        setError('This file is taking too long to thaw. Check that a machine holding your Drive is online.');
        onAnnounce?.('Thawing failed.');
        return;
      }
      refresh();
      setAttempt((value) => value + 1);
      if (phase === 'reconnecting') setPhase('opening');
    }, RETRY_MS);
    return () => clearTimeout(timer);
  }, [phase, attempt, refresh, onAnnounce]);

  useEffect(() => {
    if (phase === 'thawing' && ready) {
      setPhase('playing');
      onAnnounce?.('Video ready to play.');
    }
  }, [phase, ready, onAnnounce]);

  useEffect(() => {
    if (phase !== 'playing' || (member.state !== 'queued' && member.state !== 'filling')) return undefined;
    const timer = setInterval(() => { refresh(); }, RETRY_MS);
    return () => clearInterval(timer);
  }, [phase, member.state, refresh]);

  // Native subtitles via sidecar fetch + TextTrack API (never on idle, never touches crossOrigin)
  useEffect(() => {
    if (phase !== 'playing') return undefined;
    const el = videoRef.current;
    if (!activeSubtitlePath) {
      if (el) syncSubtitleModes(el, '');
      return undefined;
    }
    const trackMeta = subtitleTracks.find((tr) => tr.path === activeSubtitlePath);
    if (!trackMeta) return undefined;

    const cacheKey = `${item.library_id}:${activeSubtitlePath}`;
    const attachedKey = `${member.path}#${attempt}:${activeSubtitlePath}`;
    const cachedCues = subtitleCuesRef.current.get(cacheKey);
    if (cachedCues) {
      if (el) {
        if (!attachedTracksRef.current.has(attachedKey)) {
          attachSubtitleTrack(el, trackMeta, cachedCues, true);
          attachedTracksRef.current.add(attachedKey);
        }
        syncSubtitleModes(el, activeSubtitlePath);
      }
      return undefined;
    }

    const controller = new AbortController();
    fetchSidecarText(item.library_id, activeSubtitlePath, controller.signal).then((text) => {
      if (controller.signal.aborted || !text) return;
      const cues = parseVttSubtitles(text);
      subtitleCuesRef.current.set(cacheKey, cues);
      const currentEl = videoRef.current;
      if (!currentEl) return;
      if (!attachedTracksRef.current.has(attachedKey)) {
        attachSubtitleTrack(currentEl, trackMeta, cues, true);
        attachedTracksRef.current.add(attachedKey);
      }
      syncSubtitleModes(currentEl, activeSubtitlePath);
    });
    return () => controller.abort();
  }, [phase, item.library_id, member.path, attempt, activeSubtitlePath, subtitleTracks]);

  const seekTo = useCallback((target, announcementLabel = '') => {
    const clean = Math.max(0, Number(target) || 0);
    const dur = videoRef.current?.duration || durationRef.current || 0;
    if (!isTimeReachable(clean, dur, member)) {
      setPendingSeek(clean);
      onAnnounce?.(`Thawing up to ${formatTime(clean)}`);
      return;
    }
    setPendingSeek(null);
    lastTimeRef.current = clean;
    if (videoRef.current) {
      try { videoRef.current.currentTime = clean; } catch {}
    }
    onTimeChange?.(clean);
    if (announcementLabel) onAnnounce?.(`${formatTime(clean)}, ${announcementLabel}`);
  }, [member, onTimeChange, onAnnounce]);

  useEffect(() => {
    if (pendingSeek === null) return;
    const dur = videoRef.current?.duration || durationRef.current || 0;
    if (isTimeReachable(pendingSeek, dur, member)) {
      const target = pendingSeek;
      setPendingSeek(null);
      if (videoRef.current) {
        try { videoRef.current.currentTime = target; } catch {}
      }
      lastTimeRef.current = target;
      onTimeChange?.(target);
      onAnnounce?.(`Jumped to ${formatTime(target)}`);
    }
  }, [pendingSeek, member, onTimeChange, onAnnounce]);

  const flushResume = useCallback(() => {
    const el = videoRef.current;
    const t = el ? el.currentTime : lastTimeRef.current;
    const d = el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
    if (d > 0) {
      const saved = saveResume(item.library_id, member.path, t, d);
      if (saved) onResumeChangeRef.current?.();
    }
  }, [item.library_id, member.path]);

  useEffect(() => {
    const onHide = () => flushResume();
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushResume(); };
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onVisibility);
      flushResume();
      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
    };
  }, [flushResume]);

  const startPlay = useCallback(() => {
    setUserInitiated(true);
    setError('');
    setPhase('opening');
    requestAnimationFrame(() => { stageRef.current?.focus(); });
  }, []);

  const handleReplay = useCallback(() => {
    clearResume(item.library_id, member.path);
    onResumeChangeRef.current?.();
    lastTimeRef.current = 0;
    setUserInitiated(true);
    setPhase('playing');
  }, [item.library_id, member.path]);

  const { updatePosition: updateMediaPosition } = useMediaSession({
    enabled: phase === 'playing',
    title: mediaTitle,
    artist: mediaArtist,
    album: mediaAlbum,
    artworkUrl: posterUrl || portraitUrl || '',
    playbackState,
    duration: durationRef.current || knownDuration || 0,
    playbackRate: speed,
    onPlay: () => {
      if (phase === 'idle' || phase === 'ended') startPlay();
      else videoRef.current?.play?.().catch?.(() => {});
    },
    onPause: () => {
      videoRef.current?.pause?.();
    },
    onSeekBy: (delta) => {
      const cur = videoRef.current ? videoRef.current.currentTime : lastTimeRef.current;
      seekTo(Math.max(0, cur + delta));
    },
    onSeekTo: (time) => seekTo(time),
    hasPrevTrack: Boolean(prevVideo),
    hasNextTrack: Boolean(nextVideo),
    onPrevTrack: prevVideo ? () => onPickVideo?.(prevVideo) : undefined,
    onNextTrack: nextVideo ? () => onPickVideo?.(nextVideo) : undefined,
  });

  const handleLoadedMetadata = () => {
    const el = videoRef.current;
    if (!el) return;
    el.playbackRate = speed;
    if (Number.isFinite(el.duration) && el.duration > 0) {
      durationRef.current = el.duration;
      onDurationChange?.(el.duration);
    }
    onPipAvailableChange?.(Boolean(document.pictureInPictureEnabled && typeof el.requestPictureInPicture === 'function'));

    if (!appliedInitialRef.current) {
      appliedInitialRef.current = true;
      if (Number.isFinite(initialTime) && initialTime >= 0) {
        seekTo(initialTime);
      } else if (lastTimeRef.current > 0) {
        seekTo(lastTimeRef.current);
      } else {
        const saved = getResume(item.library_id, member.path);
        if (saved && !saved.done && saved.t >= 15) {
          const target = Math.max(0, saved.t - 3);
          seekTo(target);
          setResumedAt(target);
          if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
          resumeTimerRef.current = setTimeout(() => setResumedAt(null), 10_000);
        }
      }
    } else if (lastTimeRef.current > 0) {
      try { el.currentTime = lastTimeRef.current; } catch {}
    }

    if (activeSubtitlePath) {
      const cacheKey = `${item.library_id}:${activeSubtitlePath}`;
      const attachedKey = `${member.path}#${attempt}:${activeSubtitlePath}`;
      const cachedCues = subtitleCuesRef.current.get(cacheKey);
      const trackMeta = subtitleTracks.find((tr) => tr.path === activeSubtitlePath);
      if (cachedCues && trackMeta) {
        if (!attachedTracksRef.current.has(attachedKey)) {
          attachSubtitleTrack(el, trackMeta, cachedCues, true);
          attachedTracksRef.current.add(attachedKey);
        }
        syncSubtitleModes(el, activeSubtitlePath);
      }
    }

    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
    if (dur > 0) updateMediaPosition(el.currentTime, dur, el.playbackRate, { force: true });
  };

  const grabPoster = () => {
    if (corsMode && videoRef.current) capturePoster(item.library_id, member.path, videoRef.current);
  };

  const handleTimeUpdate = () => {
    const el = videoRef.current;
    if (!el) return;
    const t = el.currentTime;
    const d = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
    lastTimeRef.current = t;
    onTimeChange?.(t);
    updateMediaPosition(t, d, el.playbackRate);

    if (phase === 'playing' && nextVideo && nextVideo.state === 'cold' && d > 0 && t / d >= PREWARM_RATIO) {
      const prewarmKey = `${item.library_id}:${nextVideo.path}`;
      if (!prewarmedKeysRef.current.has(prewarmKey)) {
        prewarmedKeysRef.current.add(prewarmKey);
        onPrewarmNextRef.current?.(nextVideo);
      }
    }

    const now = Date.now();
    if (now - lastSaveAtRef.current >= 5000) {
      lastSaveAtRef.current = now;
      if (d > 0) {
        const saved = saveResume(item.library_id, member.path, t, d, now);
        if (saved) onResumeChangeRef.current?.();
      }
      grabPoster();
    }
  };

  const handleVideoError = () => {
    if (corsMode && !(videoRef.current?.readyState > 0)) corsFailedRef.current = true;
    if (member.state === 'hot') {
      hotErrorsRef.current += 1;
      if (hotErrorsRef.current >= 2) {
        setPhase('failed');
        setError("This browser can't play this file. Download it to watch in another player.");
        return;
      }
    }
    setPhase('reconnecting');
  };

  const handleEnded = () => {
    const d = videoRef.current?.duration || durationRef.current;
    if (d > 0) {
      saveResume(item.library_id, member.path, d, d);
      onResumeChangeRef.current?.();
    }
    setPlaybackState('none');
    setPhase('ended');
  };

  useImperativeHandle(ref, () => ({
    seekTo,
    seekBy: (delta) => {
      if (phase === 'idle') {
        startPlay();
        return;
      }
      const cur = videoRef.current ? videoRef.current.currentTime : lastTimeRef.current;
      seekTo(Math.max(0, cur + delta));
    },
    seekPercent: (ratio) => {
      if (phase !== 'playing') return null;
      const dur = videoRef.current?.duration || durationRef.current || 0;
      if (!Number.isFinite(dur) || dur <= 0) return null;
      const clamped = Math.max(0, Math.min(1, ratio));
      const target = dur * clamped;
      seekTo(target);
      return target;
    },
    togglePlay: () => {
      if (phase === 'idle' || phase === 'ended') {
        startPlay();
        return 'play';
      }
      const el = videoRef.current;
      if (!el) return null;
      if (el.paused) {
        el.play?.().catch?.(() => {});
        return 'play';
      }
      el.pause?.();
      return 'pause';
    },
    toggleMute: () => {
      const el = videoRef.current;
      if (!el) return null;
      el.muted = !el.muted;
      return el.muted;
    },
    adjustVolume: (delta) => {
      const el = videoRef.current;
      if (!el) return null;
      const next = Math.max(0, Math.min(1, Number((el.volume + delta).toFixed(2))));
      el.volume = next;
      if (next > 0 && el.muted) el.muted = false;
      return Math.round(next * 100);
    },
    toggleFullscreen: () => {
      const el = videoRef.current;
      if (!el) return;
      if (document.fullscreenElement) {
        document.exitFullscreen?.().catch?.(() => {});
      } else if (typeof el.requestFullscreen === 'function') {
        el.requestFullscreen().catch?.(() => {});
      } else if (typeof el.webkitEnterFullscreen === 'function') {
        el.webkitEnterFullscreen();
      }
    },
    togglePip: () => {
      const el = videoRef.current;
      if (!el) return;
      if (document.pictureInPictureElement) {
        document.exitPictureInPicture?.().catch?.(() => {});
      } else {
        el.requestPictureInPicture?.().catch?.(() => {});
      }
    },
    setSpeed: (rate) => {
      setSpeed(rate);
      savePlaybackSpeed(rate);
      onSpeedChange?.(rate);
      if (videoRef.current) {
        videoRef.current.playbackRate = rate;
        updateMediaPosition(videoRef.current.currentTime, videoRef.current.duration || durationRef.current, rate, { force: true });
      }
    },
    getCurrentTime: () => (videoRef.current ? videoRef.current.currentTime : lastTimeRef.current),
    getDuration: () => (videoRef.current?.duration || durationRef.current || 0),
    getPhase: () => phase,
    showHud,
    startPlay,
  }), [phase, seekTo, startPlay, onSpeedChange, updateMediaPosition, showHud]);

  const savedResume = getResume(item.library_id, member.path);
  const resumeLabel = savedResume && !savedResume.done && savedResume.t >= 15
    ? `Resume from ${formatTime(savedResume.t)}`
    : '';
  const idleFacts = [
    knownDuration > 0 && formatTime(knownDuration),
    formatBytes(member.size),
    member.state === 'hot' ? 'Ready' : member.state === 'cold' ? 'Thaws before playing' : 'Thawing',
  ].filter(Boolean).join(' · ');

  return (
    <div className="fridge-stage-slot">
      <div
        ref={stageRef}
        className="fridge-stage"
        tabIndex={-1}
        aria-label="Video stage"
      >
        {phase !== 'playing' && (
          <div className="fridge-stage__poster">
            <WideArt wide={posterUrl} portrait={portraitUrl} thumbIds={thumbIds} seed={artSeed} width={1280} eager />
          </div>
        )}

        {phase === 'idle' && (
          <div className="fridge-stage__idle">
            <button type="button" className="fridge-stage__play" aria-label={resumeLabel || 'Play'} onClick={startPlay}>
              <span className="fridge-stage__play-disc"><Play aria-hidden="true" /></span>
              {resumeLabel && <span className="fridge-stage__play-label">{resumeLabel}</span>}
            </button>
            <p className="fridge-stage__facts">{idleFacts}</p>
            {resumeLabel && (
              <span className="fridge-progress" aria-hidden="true">
                <span className="fridge-progress__fill" style={{ width: `${Math.min(100, (savedResume.t / savedResume.d) * 100)}%` }} />
              </span>
            )}
          </div>
        )}

        {phase === 'opening' && (
          <div className="fridge-stage__scrim">
            <span className="fridge-spinner" aria-hidden="true" />
            <p role="status">Opening…</p>
          </div>
        )}

        {phase === 'thawing' && (
          <ThawOverlay
            member={member}
            etaText={etaText}
            canPin={canPin}
            pinned={pinned}
            pinBusy={pinBusy}
            onTogglePin={onTogglePin}
          />
        )}

        {phase === 'reconnecting' && (
          <div className="fridge-stage__scrim">
            <span className="fridge-spinner" aria-hidden="true" />
            <p role="status">Reconnecting… Retrying every few seconds.</p>
          </div>
        )}

        {phase === 'playing' && src && (
          <video
            key={`${member.path}#${attempt}`}
            ref={videoRef}
            crossOrigin={corsMode ? 'anonymous' : undefined}
            src={src}
            poster={posterUrl || undefined}
            controls
            preload="metadata"
            autoPlay={userInitiated}
            onLoadedMetadata={handleLoadedMetadata}
            onLoadedData={grabPoster}
            onPlay={() => setPlaybackState('playing')}
            onPause={() => {
              setPlaybackState('paused');
              flushResume();
            }}
            onSeeked={() => {
              grabPoster();
              if (videoRef.current) {
                updateMediaPosition(
                  videoRef.current.currentTime,
                  videoRef.current.duration || durationRef.current,
                  videoRef.current.playbackRate,
                  { force: true },
                );
              }
            }}
            onTimeUpdate={handleTimeUpdate}
            onEnded={handleEnded}
            onError={handleVideoError}
            data-testid="fridge-video"
          />
        )}

        {phase === 'ended' && (
          nextVideo ? (
            <UpNextOverlay
              nextVideo={nextVideo}
              nextVideoTitle={nextVideoTitle}
              autoplay={autoplay}
              onAutoplayChange={onAutoplayChange}
              onPlayNext={() => onPickVideo(nextVideo)}
              onReplay={handleReplay}
            />
          ) : (
            <div className="fridge-stage__scrim">
              <p>Finished playing</p>
              <div className="fridge-stage__actions">
                <Button
                  type="button"
                  variant="ghost"
                  className="fridge-pill"
                  onClick={handleReplay}
                >
                  <RotateCcw aria-hidden="true" />
                  Replay
                </Button>
              </div>
            </div>
          )
        )}

        {phase === 'failed' && (
          <div className="fridge-stage__scrim">
            <p role="alert">{error}</p>
            <div className="fridge-stage__actions">
              <Button
                type="button"
                variant="ghost"
                className="fridge-pill"
                onClick={() => {
                  hotErrorsRef.current = 0;
                  setError('');
                  setAttempt((v) => v + 1);
                  setPhase('opening');
                }}
              >
                Try again
              </Button>
              {member.state === 'hot' && downloadHref && (
                <a
                  href={downloadHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="fridge-pill fridge-pill--primary"
                >
                  <Download aria-hidden="true" />
                  Download
                </a>
              )}
            </div>
          </div>
        )}

        <PlayerHud event={hudEvent} />
      </div>

      {pendingSeek !== null && (
        <p role="status" className="fridge-resume-pill">
          Thawing up to {formatTime(pendingSeek)} — playback will jump automatically once ready.
        </p>
      )}

      {resumedAt !== null && (
        <div className="fridge-resume-pill" role="status">
          <span>Resumed at {formatTime(resumedAt)}</span>
          <Button
            type="button"
            variant="ghost"
            className="fridge-pill fridge-pill--ghost"
            onClick={() => {
              clearResume(item.library_id, member.path);
              onResumeChangeRef.current?.();
              setResumedAt(null);
              seekTo(0);
            }}
          >
            Start from 0:00
          </Button>
        </div>
      )}
    </div>
  );
});

export default VodPlayer;
