import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Flame, ChevronsUp, Zap, RotateCcw } from 'lucide-react';
import { registerPageAgent } from '@/components/ui/agent';
import { ArcadeAccount } from './ArcadeSignIn';
import { startRhino } from './rhino';
import './rhino.css';

export default function CousinGame() {
  const canvas = useRef(null);
  const game = useRef(null);
  const drag = useRef(null);
  const [hud, setHud] = useState({ level: 1, broken: 0 });
  useEffect(() => registerPageAgent(), []);
  useEffect(() => {
    game.current = startRhino(canvas.current, setHud);
    return () => game.current.dispose();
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
      <canvas
        ref={canvas}
        aria-label="Rhino parkour course"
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
      <header>
        <Link to="/arcade">
          <ArrowLeft size={18} /> Rhino Rush
        </Link>
        <ArcadeAccount />
      </header>
      <section aria-live="polite">
        <b>
          Level {hud.level}　{hud.broken}/2 walls
        </b>
        <div>{hud.hint}</div>
      </section>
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
      <aside>WASD to move　Drag to look</aside>
      <footer>
        {[
          ['KeyR', 'Reset', 'R', RotateCcw],
          ['KeyF', 'Fire', 'F', Flame],
          ['ShiftLeft', 'Charge', 'Shift', Zap],
          ['Space', 'Jump', 'Space', ChevronsUp],
        ].map(([code, label, key, Icon]) => (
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
    </main>
  );
}
