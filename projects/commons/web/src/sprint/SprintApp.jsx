import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import SiteHeader from '../components/SiteHeader.jsx';
import { registerPageAgent } from '../components/ui/agent.js';
import { SprintIcon } from '../projects/ProjectIcons.jsx';
import { READY_SECONDS, SET_HOLDS, loadSettings, planStart, runStart, saveSettings } from './starter.js';
import { sound, unlockSound } from './sound.js';
import '../design/commons-theme.css';
import './sprint.css';

const CALLS = { ready: 'Get to the line', marks: 'On your marks', set: 'Set', go: 'Go' };
const seconds = (ms) => (Math.max(0, ms) / 1000).toFixed(2);

function Stopwatch({ from }) {
  const [now, setNow] = useState(from);
  useEffect(() => {
    let frame = requestAnimationFrame(function tick() {
      setNow(performance.now());
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return seconds(now - from);
}

export default function SprintApp() {
  const [settings, setSettings] = useState(loadSettings);
  const [phase, setPhase] = useState('idle');
  const [gunAt, setGunAt] = useState(0);
  const [time, setTime] = useState(null);
  const [problem, setProblem] = useState('');
  const cancel = useRef(null);
  const attempt = useRef(0);
  const active = phase !== 'idle';

  useEffect(() => registerPageAgent(), []);
  useEffect(() => {
    const previous = document.title;
    document.title = 'Sprint Start';
    return () => { document.title = previous; };
  }, []);
  useEffect(() => () => { attempt.current++; cancel.current?.(); }, []);

  useEffect(() => {
    if (!active) return undefined;
    let lock;
    let done = false;
    navigator.wakeLock?.request('screen').then((held) => {
      if (done) held.release(); else lock = held;
    }).catch(() => { /* The screen may sleep on its usual timer. */ });
    return () => { done = true; lock?.release(); };
  }, [active]);

  const reset = () => {
    attempt.current++;
    cancel.current?.();
    cancel.current = null;
    setPhase('idle');
  };

  // Phones pause timers in the background, which would fire the calls at the wrong time.
  useEffect(() => {
    if (!active || phase === 'go') return undefined;
    const stop = () => {
      if (!document.hidden) return;
      reset();
      setProblem('Start cancelled because the page was hidden.');
    };
    document.addEventListener('visibilitychange', stop);
    return () => document.removeEventListener('visibilitychange', stop);
  }, [active, phase]);

  const change = (next) => {
    const merged = { ...settings, ...next };
    setSettings(merged);
    saveSettings(merged);
  };

  const begin = async () => {
    const mine = ++attempt.current;
    setProblem('');
    setTime(null);
    setPhase('ready');
    const ready = await unlockSound();
    if (mine !== attempt.current) return;
    if (!ready) {
      setPhase('idle');
      setProblem('Sound is blocked. Allow sound for this page, then try again.');
      return;
    }
    cancel.current = runStart(planStart(settings), sound, (next, at) => {
      if (next === 'go') setGunAt(at);
      setPhase(next);
    });
  };

  const stop = () => {
    setTime(performance.now() - gunAt);
    reset();
  };

  return (
    <div className="commons-theme sprint">
      <div className="sprint-page">
        <SiteHeader product="Sprint Start" to="/sprint" icon={<SprintIcon />} />
        <main className="sprint-main" data-phase={phase}>
          <h1 className="sr-only">Sprint Start</h1>
          <div className="sprint-stage">
            <p className="sprint-call" role="status">
              {active ? CALLS[phase] : time === null ? 'On your marks, set, go' : 'Your time'}
            </p>
            {phase === 'go' && <p className="sprint-time" role="timer"><Stopwatch from={gunAt} /></p>}
            {!active && time !== null && <p className="sprint-time">{seconds(time)}</p>}
          </div>
          {!active && (
            <div className="sprint-settings">
              <div>
                <h2 id="sprint-ready">Seconds to reach the line</h2>
                <SegmentedControl aria-labelledby="sprint-ready" value={String(settings.ready)} onValueChange={(value) => value && change({ ready: Number(value) })}>
                  {READY_SECONDS.map((value) => <SegmentedControlItem key={value} value={String(value)}>{value}</SegmentedControlItem>)}
                </SegmentedControl>
              </div>
              <div>
                <h2 id="sprint-hold">Wait after “Set”</h2>
                <SegmentedControl aria-labelledby="sprint-hold" value={settings.hold} onValueChange={(value) => value && change({ hold: value })}>
                  {Object.entries(SET_HOLDS).map(([id, { label, range: [low, high] }]) => (
                    <SegmentedControlItem key={id} value={id} className="sprint-hold">
                      <span>{label}</span><small>{low === high ? `${low}s` : `${low} to ${high}s`}</small>
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>
            </div>
          )}
          <p className="sprint-problem" role="alert">{problem}</p>
          {phase === 'idle' && <Button size="lg" className="sprint-action" onClick={begin}>Start</Button>}
          {phase === 'go' && <Button size="lg" className="sprint-action" onClick={stop}>Stop</Button>}
          {active && phase !== 'go' && <Button size="lg" variant="outline" className="sprint-action" onClick={reset}>Cancel</Button>}
        </main>
      </div>
    </div>
  );
}
