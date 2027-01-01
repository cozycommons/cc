import React, { useEffect, useRef, useState } from 'react';
import { PixelCanvas } from '../chefs/PixelStage.jsx';
import SiteHeader from '../components/SiteHeader.jsx';
import { registerPageAgent } from '../components/ui/agent.js';
import { READY_SECONDS, SET_HOLDS, loadSettings, planStart, runStart, saveSettings } from './starter.js';
import { sound, unlockSound } from './sound.js';
import { drawRace } from './trackScene.js';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import '../chefs/poke.css';
import './sprint.css';

const CALLS = { idle: 'Who’s fast?', ready: 'Get to the line!', marks: 'On your marks', set: 'Set', go: 'Go!' };
const WINS = { fish: 'Fishini by a fin!', steak: 'Steakolo by a sneaker!' };
const LOOKS = {
  idle: 'A round pixel fish and steak in sneakers on a running track, and a sleeping cat',
  ready: 'The fish and the steak jog to their starting lines',
  marks: 'The fish and the steak crouch at their starting lines while the cat wakes up',
  set: 'The fish and the steak lean over their starting lines',
  go: 'The fish and the steak race down the track',
};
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

function Tiles({ label, name, items, value, onChange }) {
  return (
    <div className="sv-field">
      <span className="sp-label" aria-hidden="true">{label}</span>
      <div className="cc-segmented sp-tiles" role="radiogroup" aria-label={label}>
        {items.map(({ key, title, note }) => (
          <label key={key} className="cc-segmented__item">
            <input type="radio" className="sv-radio" name={name} checked={key === value} onChange={() => onChange(key)}
              aria-label={note ? `${title}, ${note}` : String(title)} />
            <span>{title}{note && <small>{note}</small>}</span>
          </label>
        ))}
      </div>
    </div>
  );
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

  const scene = !active && time !== null ? 'done' : phase;
  const winner = Math.floor((time ?? 0) / 10) % 2 ? 'steak' : 'fish';
  const call = scene === 'done' ? WINS[winner] : CALLS[phase];

  return (
    <div className="sv-page">
      <SiteHeader product="Sprint Start" to="/sprint" icon="👟" />
      <main className="sv-main pk sp-main">
        <h1 className="sr-only">Sprint Start</h1>
        <p className="pk-say" role="status">{call}</p>
        <div className="pk-stage">
          <PixelCanvas draw={drawRace} frame={{ phase: scene, winner }} bump={scene} label={LOOKS[scene] ?? call} />
        </div>
        <div className="sp-panel">
          {phase === 'go' && <p className="pk-count" role="timer"><Stopwatch from={gunAt} /></p>}
          {scene === 'done' && <p className="pk-count">{seconds(time)}</p>}
          {scene === 'idle' && (
            <>
              <Tiles label="Seconds to reach the line" name="ready" value={settings.ready} onChange={(ready) => change({ ready })}
                items={READY_SECONDS.map((key) => ({ key, title: key }))} />
              <Tiles label="Wait after “Set”" name="hold" value={settings.hold} onChange={(hold) => change({ hold })}
                items={Object.entries(SET_HOLDS).map(([key, { label, range: [low, high] }]) => ({ key, title: label, note: low === high ? `${low}s` : `${low} to ${high}s` }))} />
            </>
          )}
        </div>
        <p className="sp-problem" role="alert">{problem}</p>
        {phase === 'idle' && <button type="button" className="sv-key sv-key--go pk-go" onClick={begin}>{scene === 'done' ? 'Race again' : 'Start'}</button>}
        {phase === 'go' && <button type="button" className="sv-key sv-key--gold pk-go" onClick={stop}>Stop</button>}
        {active && phase !== 'go' && <button type="button" className="sv-key pk-go" onClick={reset}>Cancel</button>}
        {scene === 'done' && <div className="pk-links"><button type="button" onClick={() => setTime(null)}>Change the start</button></div>}
      </main>
    </div>
  );
}
