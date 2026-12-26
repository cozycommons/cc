import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { registerPageAgent } from '@/components/ui/agent';
import { ArcadeAccount } from './ArcadeSignIn';
import '../design/commons-theme.css';
import '@cozy/design-system/cozy-wabi/quiet.css';
import './lily-pairs.css';

const flowers = [
  ['Daisy', '#fffdf1', 12, 7],
  ['Poppy', '#ff7054', 4, 19],
  ['Violet', '#ba9bff', 5, 14],
  ['Sunflower', '#ffcf42', 15, 6],
  ['Lotus', '#ffaaca', 8, 10],
  ['Bluebell', '#76daff', 6, 12],
];

function deal() {
  const deck = [...flowers, ...flowers];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return { deck, turns: 0, open: [], matched: [] };
}

function Blossom({ flower: [name, color, count, width] }) {
  return (
    <g className="lily-flower">
      {Array.from({ length: count }, (_, i) => (
        <ellipse key={i} cx="50" cy="32" rx={width} ry="18" fill={color}
          stroke="#ffffff75" strokeWidth="1.5" transform={`rotate(${i * 360 / count} 50 50)`} />
      ))}
      <circle cx="50" cy="50" r="12" fill={name === 'Sunflower' ? '#80462b' : '#f9ae28'} />
      <ellipse cx="48" cy="46" rx="6" ry="4" fill="#fff3af" opacity=".7" />
    </g>
  );
}

function Pad({ index, flower, matched, visible, onPick }) {
  return (
    <button type="button" className="lily-pad" aria-disabled={visible}
      aria-label={`Pad ${index + 1}, ${visible ? flower[0] : 'hidden'}${matched ? ', matched' : ''}`}
      onClick={onPick}>
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <g transform={`rotate(${index * 137} 50 50)`}>
          <path d="M78 17A43 43 0 1 0 91 37L53 49Z" fill="url(#lily-leaf)" stroke="#d3ed92" strokeWidth="2" />
          <path d="M49 50L23 31M49 50L17 63M49 50L43 84M49 50L77 72M49 50L48 16"
            stroke="#32875b" strokeWidth="2" opacity=".35" />
          <path d="M14 43Q17 26 35 17" fill="none" stroke="#f9ffbc" strokeWidth="4" strokeLinecap="round" opacity=".6" />
          <circle cx="32" cy="37" r="6" fill="#dcffff95" />
          <circle cx="30" cy="35" r="2" fill="white" />
          <circle cx="24" cy="46" r="2.6" fill="#dcffff" />
        </g>
        {visible && <Blossom flower={flower} />}
      </svg>
    </button>
  );
}

export default function LilyPairs() {
  const [game, setGame] = useState(deal);
  const { deck, open, matched, turns } = game;
  const won = matched.length === deck.length;
  useEffect(() => registerPageAgent(), []);
  useEffect(() => {
    if (open.length !== 2) return;
    const timer = setTimeout(() => setGame(prev => ({ ...prev, open: [] })), 900);
    return () => clearTimeout(timer);
  }, [open]);

  function pick(i) {
    if (open.length === 2 || open.includes(i) || matched.includes(i)) return;
    if (!open.length) {
      setGame({ ...game, open: [i] });
      return;
    }
    const pair = [open[0], i];
    const match = deck[open[0]] === deck[i];
    setGame({ deck, turns: turns + 1, open: match ? [] : pair,
      matched: match ? matched.concat(pair) : matched });
  }

  return (
    <div className="commons-theme commons-quiet lily-page">
      <header>
        <Link to="/arcade"><ArrowLeft size={18} /> Cozy Arcade</Link>
        <ArcadeAccount />
      </header>
      <main>
        <h1>Lily Pairs</h1>
        <p role="status">{won ? `All six pairs in ${turns} turns!` : 'Tap two lily pads to find matching flowers.'}</p>
        <div className="lily-pond">
          <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
            <linearGradient id="lily-leaf" x2="0" y2="1">
              <stop stopColor="#c1e866" /><stop offset="1" stopColor="#61bb69" />
            </linearGradient>
          </svg>
          {deck.map((flower, i) => (
            <Pad key={i} index={i} flower={flower} matched={matched.includes(i)}
              visible={open.includes(i) || matched.includes(i)} onPick={() => pick(i)} />
          ))}
        </div>
        <div className="lily-controls">
          <span aria-live="polite">{matched.length / 2} of 6 pairs</span>
          <span>{turns} {turns === 1 ? 'turn' : 'turns'}</span>
          <Button onClick={() => setGame(deal())}><RotateCcw />{won ? 'Play again' : 'Restart'}</Button>
        </div>
      </main>
    </div>
  );
}
