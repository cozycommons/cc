import { useEffect, useRef } from 'react';
import { FPS, H, W, drawStage, painter } from './pixelFood.js';

const LOOKS = { fish: 'A chunky pixel fish in sneakers', steak: 'A chunky pixel steak in sneakers' };

// Draws `frame` on a small canvas FPS times a second. The browser stops the clock when the tab is
// hidden, and with reduced motion it draws only when something changes.
export function PixelCanvas({ draw, frame, label, width = W, height = H, bump }) {
  const canvas = useRef(null);
  const latest = useRef(null);
  const started = useRef(null); // the tick of the last bump
  useEffect(() => {
    latest.current = frame;
    const ctx = canvas.current?.getContext?.('2d');
    if (ctx && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) draw(painter(ctx), { ...frame, tick: 0, since: 99 });
  });
  useEffect(() => { started.current = null; }, [bump]);
  useEffect(() => {
    const ctx = canvas.current?.getContext?.('2d');
    if (!ctx || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return undefined;
    const px = painter(ctx);
    let drawn = null;
    let raf = 0;
    const loop = (now) => {
      const tick = Math.floor(now / 1000 * FPS);
      if (tick !== drawn || started.current === null) {
        drawn = tick;
        started.current ??= tick;
        draw(px, { ...latest.current, tick, since: tick - started.current });
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [draw]);
  return <canvas ref={canvas} width={width} height={height} className="pk-canvas" role="img" aria-label={label} />;
}

export default function PixelStage({ bump, ...frame }) {
  const icy = frame.layers[0] < -1;
  return <PixelCanvas draw={drawStage} frame={frame} bump={`${bump}:${frame.mood}`} label={`${LOOKS[frame.food]}${icy ? ', still frozen inside' : ''}`} />;
}
