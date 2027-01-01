import React, {useEffect, useState} from 'react';
import {TreeArt} from './kidsArt.jsx';
import {KIDS_SOUNDS, playNote} from './kidsSounds.js';
import {growth, loadStars, sawStars} from './kidsStars.js';

const GROW_AFTER_MS = 900;
const SHAKE = [0, -5, 5, -3, 2, 0].map((turn) => ({transform: `rotate(${turn}deg)`}));
const calm = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export default function KidsTree() {
  const [stars] = useState(loadStars);
  const [shown, setShown] = useState(stars.seen);
  const [shakes, setShakes] = useState(0);
  const now = growth(shown);
  const grew = shown > stars.seen;

  useEffect(() => {
    if (stars.points === stars.seen) return undefined;
    const timer = setTimeout(() => {
      setShown(stars.points);
      sawStars();
      if (growth(stars.points).size > growth(stars.seen).size) KIDS_SOUNDS.rainbow();
      else KIDS_SOUNDS.pop();
    }, GROW_AFTER_MS);
    return () => clearTimeout(timer);
  }, [stars]);

  const shake = (element) => {
    playNote(shakes % 7);
    setShakes(shakes + 1);
    if (!calm()) element.firstElementChild.animate?.(SHAKE, {duration: 620, easing: 'ease-out'});
  };

  return (
    <button
      type="button"
      className={`km-toy km-tree${grew ? ' has-grown' : ''}`}
      aria-label={`Star tree, ${shown} ${shown === 1 ? 'star' : 'stars'}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => shake(event.currentTarget)}
    >
      <TreeArt key={now.size} size={now.size} stars={now.stars} />
    </button>
  );
}
