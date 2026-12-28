import React, { useEffect, useRef, useState } from 'react';
import music from './ridge-run.mp3';

const lanes = ['A', 'S', 'D', 'F'];
const colors = ['#55e6c0', '#ffd762', '#fe87b5', '#98baff'];
const pattern = [0, 1, 3, 2, 0, 2, 1, 3, 2, 3, 1, 0, 3, 1, 2, 0, 1, 2, 3, 2, 1, 0, 2, 3, 1, 3, 0, 2];

export default function RidgeRhythm({ level, muted, score, onContinue, sound }) {
  const audio = useRef(null);
  const pads = useRef([]);
  const notes = useRef([]);
  const points = useRef(0);
  const [view, setView] = useState({ phase: 'ready', time: 0, label: '' });
  const playing = view.phase === 'play';
  function start() {
    points.current = 0;
    notes.current = pattern.map((lane, i) => ({ lane: (lane + level - 1) % 4, at: 1.54 + 0.5 * i }));
    audio.current.currentTime = 0;
    audio.current
      .play()
      .catch(() => setView({ phase: 'ready', time: 0, label: 'Press Enter to start audio' }));
    setView({ time: 0, phase: 'play', label: 'Get ready' });
  }
  function hit(lane) {
    if (!playing) return;
    const pad = pads.current[lane];
    pad.animate(
      [
        { backgroundColor: colors[lane], boxShadow: 'inset 0 0 36px white' },
        { backgroundColor: '#10162ac9', boxShadow: 'inset 0 0 0 transparent' },
      ],
      { duration: 310, easing: 'ease-out' },
    );
    pad.querySelector('span').animate(
      [
        { transform: 'translateY(-50%) scale(.82)', backgroundColor: colors[lane] },
        { transform: 'translateY(-50%) scale(1)', backgroundColor: 'transparent' },
      ],
      { duration: 240 },
    );
    const now = audio.current.currentTime;
    const note = notes.current.find((n) => !n.hit && n.lane === lane && Math.abs(n.at - now) < 0.19);
    let label = 'Off beat';
    if (note) {
      note.hit = true;
      const perfect = Math.abs(note.at - now) < 0.085;
      points.current += perfect ? 100 : 50;
      label = perfect ? 'Perfect +100' : 'Good +50';
      sound('tap');
    }
    setView((prev) => ({ ...prev, label }));
  }
  useEffect(() => {
    if (!playing) return;
    let id;
    const update = () => {
      const time = audio.current.currentTime;
      let missed = false;
      for (const note of notes.current) {
        if (!note.hit && time > note.at + 0.19) {
          note.hit = true;
          missed = true;
        }
      }
      setView((prev) => ({ ...prev, time, label: missed ? 'Miss' : prev.label }));
      id = requestAnimationFrame(update);
    };
    update();
    return () => cancelAnimationFrame(id);
  }, [playing]);
  function advance() {
    if (view.phase === 'ready') start();
    else if (view.phase === 'done') onContinue(points.current);
  }
  useEffect(() => {
    function key(e) {
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      const lane = lanes.indexOf(e.code.slice(3));
      if (lane >= 0) hit(lane);
      if (e.code === 'Enter' || e.code === 'Space') {
        e.preventDefault();
        advance();
      }
      if (e.code === 'KeyR' && view.phase === 'done') start();
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  return (
    <div className="ridge-rhythm">
      <audio
        src={music}
        ref={audio}
        muted={muted}
        onEnded={() => {
          sound('finish');

          setView({ phase: 'done', time: 16, label: '' });
        }}
      />
      <h2>{playing ? 'Ridge Rhythm' : 'Keyboard hit!'}</h2>
      {playing ? (
        <>
          <strong>
            {points.current} points　{view.label}
          </strong>
          <div className="ridge-lanes">
            {lanes.map((key, i) => (
              <button
                ref={(el) => {
                  pads.current[i] = el;
                }}
                key={key}
                style={{ '--lane': colors[i] }}
                onPointerDown={() => hit(i)}
                aria-label={key}
              >
                {notes.current.map((note, j) =>
                  note.lane === i && !note.hit && note.at - view.time < 1.65 ? (
                    <i key={j} style={{ top: `${86 - (note.at - view.time) * 56}%` }} />
                  ) : null,
                )}
                <span>{key}</span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          {view.phase === 'ready' ? (
            <>
              <h3>Ridge Rhythm</h3>
              <p>Press A, S, D or F as each note reaches its letter, or tap the lane.</p>
              <span>{view.label}</span>
            </>
          ) : (
            <>
              <p>
                {points.current} rhythm points
                <br />
                {score + points.current} total points
              </p>
              <button onClick={start}>Replay song (R)</button>
            </>
          )}
          <button onClick={advance}>{view.phase === 'ready' ? 'Start song' : 'Resume run'} (Enter)</button>
        </>
      )}
    </div>
  );
}
