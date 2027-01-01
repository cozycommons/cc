import { useEffect, useState } from 'react';

function elapsedSince(timestamp, now) {
  const started = Date.parse(timestamp);
  return Number.isFinite(started) ? Math.max(0, (now - started) / 1000) : 0;
}

export function useExerciseTimers({
  isVisible, isResting, startedAt, restStartedAt, restDuration, liftStartedAt, liftDuration,
}) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isVisible) return;
    let timer;
    const tick = () => setTick(value => value + 1);
    function updateVisibility() {
      clearInterval(timer);
      if (document.visibilityState === 'hidden') return;
      tick();
      timer = setInterval(tick, 1000);
    }

    updateVisibility();
    document.addEventListener('visibilitychange', updateVisibility);
    window.addEventListener('focus', updateVisibility);
    window.addEventListener('pageshow', updateVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', updateVisibility);
      window.removeEventListener('focus', updateVisibility);
      window.removeEventListener('pageshow', updateVisibility);
    };
  }, [isVisible]);

  const now = Date.now();
  return {
    elapsedSeconds: Math.floor(elapsedSince(startedAt, now)),
    phaseElapsed: elapsedSince(isResting ? restStartedAt : liftStartedAt, now),
    phaseDuration: isResting ? restDuration : liftDuration,
  };
}

export function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}
export function formatCountdownClock(totalSeconds) {
  return formatClock(Math.ceil(Math.max(0, Number(totalSeconds) || 0)));
}
