import { quests } from './rhinoStory';
import RidgeRhythm from './RidgeRhythm';
import { takeSnapshot, watchPreview } from './rhinoPreview';
import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Volume2,
  VolumeX,
  ArrowLeft,
  Sparkles,
  Repeat2,
  Flame,
  ChevronsUp,
  Zap,
  RotateCcw,
} from 'lucide-react';
import { registerPageAgent } from '@/components/ui/agent';
import { ArcadeAccount } from './ArcadeSignIn';
import { startRhino } from './rhino';
import './rhino.css';

// Vite replaces the module, but Three owns a long-lived animation loop outside React.
let startScene = startRhino;
const previews = new Set();
if (import.meta.hot) {
  import.meta.hot.accept('./rhino.js', (next) => {
    if (!next) return;
    startScene = next.startRhino;
    for (const restart of previews) restart();
  });
}

export default function CousinGame() {
  const canvas = useRef(null);
  const game = useRef(null);
  const resume = useRef(null);
  const drag = useRef(null);
  const [muted, setMuted] = useState(false);
  const muteRef = useRef(false);
  const [hud, setHud] = useState({ level: 1, broken: 0 });
  useEffect(() => registerPageAgent(), []);
  useEffect(() => {
    let stop;
    function restart() {
      stop?.();
      const saved = import.meta.hot ? (game.current?.snapshot?.() ?? resume.current ?? takeSnapshot()) : null;
      game.current?.dispose();
      game.current = startScene(canvas.current, setHud, saved);
      game.current.sound.mute(muteRef.current);
      if (import.meta.hot) stop = watchPreview(game);
    }
    restart();
    if (import.meta.hot) previews.add(restart);
    return () => {
      stop?.();
      previews.delete(restart);
      if (import.meta.hot) resume.current = game.current.snapshot();
      game.current.dispose();
      game.current = null;
    };
  }, []);
  function toggleSound() {
    muteRef.current = !muteRef.current;
    game.current.sound.mute(muteRef.current);
    setMuted(muteRef.current);
    if (!muteRef.current) game.current.sound.play('tap');
  }
  useEffect(() => {
    function key(e) {
      if (e.code === 'KeyM' && !e.repeat && !e.metaKey && !e.ctrlKey) toggleSound();
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  function steer(e) {
    const el = e.currentTarget;
    if (!el.hasPointerCapture(e.pointerId)) return;
    const box = el.getBoundingClientRect();
    const x = e.clientX - box.left - box.width / 2;
    const y = e.clientY - box.top - box.height / 2;
    const radius = Math.max(34, Math.hypot(x, y));
    game.current.stick.x = x / radius;
    game.current.stick.y = y / radius;
    el.firstChild.style.transform = `translate(${(34 * x) / radius}px,${(34 * y) / radius}px)`;
  }
  return (
    <main className="rhino">
      {import.meta.env.DEV && (
        <details className="test-levels">
          <summary>Levels</summary>
          <nav aria-label="Test levels">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((n) => (
              <a
                key={n}
                href={
                  n >= 8 ? '?scene=' + n : n === 7 ? '?scene=rush' : n === 5 ? '?scene=kito' : '?level=' + n
                }
              >
                {n}
                {n === 5
                  ? ' Maze'
                  : n === 7
                    ? ' Rush'
                    : n === 11
                      ? ' Key'
                      : n === 12
                        ? ' Free'
                        : n === 13
                          ? ' Fly'
                          : ''}
              </a>
            ))}
            <a href="?scene=train">Train</a>
            <a href="?scene=manor">Manor</a>
            <a href="?scene=pot">Pot</a>
            <a href="?scene=apples">Apples</a>
            <a href="?scene=cage">Cage</a>
          </nav>
        </details>
      )}
      <details className="rhino-credits">
        <summary aria-label="Model credits" title="Model credits">
          ⓘ
        </summary>
        <div>
          <b>Animal models</b>
          <p>
            <a href="https://vinish.dev/free-3d-models/horses" target="_blank" rel="noreferrer">
              Arabian Horse by vinish.dev
            </a>{' '}
            ·{' '}
            <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">
              CC BY 4.0
            </a>
            . Adapted with a spiral horn, spell glow, blended animation and scale changes.
          </p>
          <p>
            <a href="https://grab3d.com/models/animals/rhino/" target="_blank" rel="noreferrer">
              Rhino by Grab3D
            </a>
            ,{' '}
            <a href="https://mint.gg/free-3d-models/reticulated-giraffe" target="_blank" rel="noreferrer">
              Reticulated Giraffe
            </a>{' '}
            and{' '}
            <a href="https://mint.gg/free-3d-models/green-dragon" target="_blank" rel="noreferrer">
              Green Dragon
            </a>{' '}
            by Mint · CC0. Adapted for movement and flight.
          </p>
        </div>
      </details>
      <div className="damage-glow" aria-hidden="true" />
      <canvas
        ref={canvas}
        aria-label="Rhino and unicorn parkour course"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = [e.clientX, e.clientY];
        }}
        onPointerMove={(e) => {
          if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          game.current.look(e.clientX - drag.current[0], e.clientY - drag.current[1]);
          drag.current = [e.clientX, e.clientY];
        }}
        onLostPointerCapture={() => (drag.current = null)}
      />
      <button
        className="sound-control"
        aria-label={muted ? 'Enable sound (M)' : 'Mute sound (M)'}
        onClick={toggleSound}
      >
        {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
      </button>
      {hud.haunt && !hud.level ? (
        <div className="vesper">
          <strong>{hud.started ? hud.speaker : 'Midnight Crossing'}</strong>
          <p>{hud.hint}</p>
          <button onClick={() => game.current.action('Enter')}>
            {hud.started ? 'Skip' : 'Play scene'} ↵
          </button>
        </div>
      ) : hud.finishedTrail ? (
        <section className="hunt">
          <b>Chapter Two complete · Level 6/6</b>
          <p>Bram, Lyra and Kito escaped together!</p>
          <a className="rush-link" href="?scene=rush" ref={(link) => link?.focus()}>
            Chapter Three · Rush Hour →
          </a>
          <button onClick={() => game.current.replay()}>Play again</button>
        </section>
      ) : hud.ending ? (
        <div className="lantern-end">
          <strong>{hud.speaker}</strong>
          <p>{hud.line}</p>
        </div>
      ) : hud.bonus ? (
        <RidgeRhythm
          level={hud.level}
          score={hud.score}
          muted={muted}
          sound={game.current.sound.play}
          onContinue={(points) => game.current.continueRun(points)}
        />
      ) : (
        <>
          <header>
            <Link to="/arcade">
              <ArrowLeft size={18} /> Rhino Rush
            </Link>
            <ArcadeAccount />
          </header>
          {!hud.hunt && hud.story && (
            <button className="quest-note" onClick={() => game.current.toggleJournal()}>
              <b>
                {hud.complete ? '✓ ' : ''}
                Talk to {quests[hud.level - 1]?.name ?? 'Home'} <kbd>E</kbd>
              </b>{' '}
              {hud.story}
            </button>
          )}
          {hud.journal && (
            <div
              className="lantern-dialog"
              role="dialog"
              aria-label={hud.maze ? 'Meet Kito' : 'Village conversation'}
            >
              <div>
                <b>{hud.dialogue[hud.line][0]}</b>
                <span>
                  {hud.line + 1} of {hud.dialogue.length}
                </span>
                <p aria-live="polite">{hud.dialogue[hud.line][1]}</p>
                {!hud.maze && (
                  <button onClick={() => game.current.toggleJournal()}>
                    Close <kbd>Esc</kbd>
                  </button>
                )}
                <button onClick={() => game.current.nextLine()}>
                  {hud.line + 1 === hud.dialogue.length
                    ? hud.maze
                      ? 'Play as Kito'
                      : 'Back to trail'
                    : 'Next'}{' '}
                  <kbd>Enter</kbd>
                </button>
              </div>
            </div>
          )}
          {hud.haunt ? (
            <section className="hunt">
              <small>CHAPTER FOUR · MIDNIGHT MANOR</small>
              <b>
                {hud.level === 1
                  ? 'Cauldron climb'
                  : hud.level === 10
                    ? '10 · The Crooked Stair'
                    : hud.level === 11
                      ? '11 · The Lost Key'
                      : hud.level === 2
                        ? '12 · Use the golden key'
                        : hud.level === 12
                          ? '12 · Fire in the Rafters'
                          : hud.level === 13
                            ? '13 · Dragon Flight'
                            : '14 · The Haunted Hall'}
                {' · '}
                {hud.progress}%
              </b>
              {hud.freed && <small>Dragon unlocked · {hud.dragon ? 'Dragon' : 'Switch with Q or tap'}</small>}
              <div>{hud.complete ? 'Everyone escaped Midnight Manor!' : hud.hint}</div>
              {hud.complete && <button onClick={() => game.current.action('Enter')}>Play again ↵</button>}
            </section>
          ) : hud.rush ? (
            <section>
              <small>CHAPTER THREE　 /　 0{hud.level}</small>
              <b>
                {hud.level === 7 ? 'Rush Hour' : hud.level === 8 ? 'Sunset Express' : 'Midnight Exit'}　
                {hud.progress}%
              </b>
              <div>{hud.hint}</div>
              {hud.won && (
                <button style={{ pointerEvents: 'auto' }} onClick={() => game.current.action('Enter')}>
                  {hud.level === 9 ? 'Midnight Manor' : 'Next freeway'} ↵
                </button>
              )}
              {hud.caption && <b>{hud.caption}</b>}
            </section>
          ) : hud.maze ? (
            <section className="hunt">
              <b>Chapter Two　Escape the Zoo · Level 5/6</b>
              <div>{hud.unlocked ? 'Reach the green exit' : 'Find Kito and dodge the keepers'}</div>
            </section>
          ) : hud.hunt ? (
            <section className="hunt">
              <b>
                Apple hunt　{hud.hunt.count}/{hud.hunt.required}　{hud.hunt.seconds}s
              </b>
              {hud.hunt.phase === 'running' ? (
                <span style={{ fontSize: 26, transform: 'rotate(' + hud.hunt.bearing + 'rad)' }}>↑</span>
              ) : (
                <>
                  <div>
                    {hud.hunt.phase === 'won'
                      ? 'Ten apples! Lark is waiting at Snow Pass.'
                      : hud.hunt.phase === 'lost'
                        ? 'Time’s up · 10 apples in 30 seconds'
                        : 'Follow the arrow · 10 apples in 30 seconds'}
                  </div>
                  <button onClick={() => game.current.huntAction()}>
                    {hud.hunt.phase === 'won'
                      ? 'Continue to Snow Pass'
                      : hud.hunt.phase === 'lost'
                        ? 'Retry'
                        : 'Start hunt'}{' '}
                    (Enter)
                  </button>
                </>
              )}
            </section>
          ) : (
            <section aria-live="polite">
              <small>
                {hud.level > 3 ? 'Chapter Two　Escape the Zoo' : 'Chapter One　The Lantern Trail'}
              </small>
              <b>
                Level {hud.level}/{hud.level > 3 ? 6 : 3}　{hud.broken}/3 walls
              </b>
              <div className="rhino-hp">
                <span>♥ {hud.hp ?? 100} HP</span>
                <meter min="0" max="100" value={hud.hp ?? 100} aria-label="Health" />
              </div>
              <div>{hud.hint}</div>
            </section>
          )}
          <button
            className="rhino-stick"
            aria-label="Move"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              steer(e);
            }}
            onPointerMove={steer}
            onLostPointerCapture={(e) => {
              game.current.stick.x = game.current.stick.y = 0;
              e.currentTarget.firstChild.style.transform = '';
            }}
          >
            <span />
          </button>
          <aside>{hud.maze || hud.haunt ? 'WASD to move' : 'WASD to move　Drag to look'}</aside>
          <button className="rhino-switch" onClick={() => game.current.action('KeyQ')}>
            <Repeat2 size={18} />{' '}
            {hud.dragon
              ? 'To Rhino'
              : hud.giraffe
                ? hud.freed
                  ? 'To Dragon'
                  : 'To Rhino'
                : hud.magic
                  ? hud.unlocked
                    ? 'To Giraffe'
                    : 'To Rhino'
                  : 'To Unicorn'}{' '}
            <kbd>Q</kbd>
          </button>
          <footer>
            {[
              ['KeyR', 'Reset', 'R', RotateCcw],
              [
                'KeyF',
                hud.giraffe ? 'Spit' : hud.magic ? (hud.rush ? 'Bridge' : 'Spell') : 'Fire',
                'F',
                hud.magic ? Sparkles : Flame,
              ],
              ['ShiftLeft', hud.magic || hud.giraffe ? 'Dash' : 'Charge', 'Shift', Zap],
              ['Space', hud.dragon && hud.level === 13 ? 'Fly' : 'Jump', 'Space', ChevronsUp],
            ]
              .filter(([code]) =>
                hud.haunt
                  ? ['Space', 'KeyR'].includes(code) ||
                    (hud.giraffe && [12, 14].includes(hud.level) && code === 'KeyF')
                  : hud.maze
                    ? code === 'KeyR'
                    : (!hud.hunt && (!hud.giraffe || hud.level === 6)) || code !== 'KeyF',
              )
              .map(([code, label, key, Icon]) => (
                <button
                  key={code}
                  onPointerDown={() => game.current.action(code)}
                  onClick={(e) => {
                    if (!e.detail) game.current.action(code);
                  }}
                >
                  <Icon />
                  {label}
                  <kbd>{key}</kbd>
                </button>
              ))}
          </footer>
        </>
      )}
    </main>
  );
}
