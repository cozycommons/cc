import React from 'react';

// Hand-placed 32x32 pixel-art Cozy Coach gamer boy — sibling of CozyMascot.jsx using
// the exact same Cozy-wabi pixel grid, outlines, proportions, and warm palette:
// terracotta & butter-gold over-ear gaming headset with mint LEDs, left-side boom mic,
// and a tiny floating mint tactical ping sparkle instead of the sleepy 'z'.
const GRID_32 = [
  '................................',
  '................................',
  '................................',
  '..M.......AAAAAAA...............',
  '.M+M....AaDEEDCCCCAA............',
  '..M....AaDYYYYYYYYCCA...........',
  '......AaYJJJJJJJJJJYCA..........',
  '.....AaYJkkkkkkkkkkJYCA.........',
  '....AaYJKkbbKkkkkkKkkJYA........',
  '....aYJKkkKkkjkkkjkkkkJYa.......',
  '...AYJKkkKkkjkkkkkjkkkkJYA......',
  '...AYJKkkkkskkkksskkkskkJYA.....',
  '...aCJksskkkkskssskkkkskJCa.....',
  '..AACJTsssssssssssssssssJTCA....',
  '..ADYTsssstttssssstttssssTYDA...',
  '..ACMTsssseeessssseeessssTMCA...',
  '..ACMTssssQehsssssQehssssTMCA...',
  '..ACMTsssshehssssshehssssTMCA...',
  '..ADYTsssssssssssssssssssTYDA...',
  '..AACTTsscssssTssssscsssTTCAA...',
  '...AALLtsssssLvssssssssstTAA....',
  '.....LLLLLLLLTTuTTTTTTTT........',
  '.........hmgggggggnh............',
  '........hmggoWWWoggnh...........',
  '........hsLUUUUUUULsh...........',
  '........hmLvVMVVVVLnh...........',
  '........hgLVVVVVVVLnh...........',
  '........hLuuuuuuuuuLh...........',
  '.......LvvvvvvvvvvvvvL..........',
  '.........aDCA...aDCA............',
  '.........AAAA...AAAA............',
  '................................',
];

const SHUT_ROWS = [
  '..........ttt.....ttt...........',
  '..........ttt.....ttt...........',
  '..........eee.....eee...........',
];
const SHUT_TOP = 15;

// Cozy-wabi tokens matching CozyMascot.jsx + mint headset LED & ping sparkle (M, +).
const LIGHT = {
  M: '#4fd8b0',
  '+': '#d9fff3',
  A: '#6a2b1c', a: '#93492d', C: '#c4673f', D: '#e08a5c', E: '#f8c08f',
  Y: '#f0c477', y: '#fbe3a6', G: '#d39155',
  Q: '#fffaf0',
  J: '#1c1716', k: '#2b2421', K: '#3a3440', j: '#211b1a', b: '#8a97ad',
  h: '#6b4532',
  T: '#a85d43', s: '#fbd9b8', t: '#eab18c', e: '#3e2419',
  g: '#69755a', n: '#465243', m: '#8e9b78',
  L: '#3f4652', v: '#7c8a99', V: '#5f6b7b', u: '#a7b4c2',
  U: '#3d5f8f', W: '#e6f6ff', o: '#bcd6dc', c: '#e2dbe8',
};

const DARK = {
  J: '#524858',
  h: '#84563b',
  M: '#6cf2cf',
  '+': '#ecfff9',
};

const BODY_KEYS = [...'JThAaCDEYyGQkKjbtsegnmLvVUuoWcM+'];
const DARK_KEYS = Object.keys(DARK);

function runs(grid, keys, top = 0) {
  return keys.map((k, i) => {
    const later = (ch) => keys.indexOf(ch) >= i;
    let d = '';
    let px = 0;
    let py = 0;
    grid.forEach((row, y) => {
      for (let x = 0; x < row.length; x += 1) {
        if (row[x] !== k) continue;
        let w = 0;
        for (let j = x; later(row[j]); j += 1) if (row[j] === k) w = j - x + 1;
        d += (d ? `m${x - px} ${y + top - py}` : `M${x} ${y + top}.5`) + `h${w}`;
        px = x + w;
        py = y + top;
        x += w - 1;
      }
    });
    return [k, d];
  }).filter(([, d]) => d);
}

const cache = new Map();

function encode(tone) {
  if (cache.has(tone)) return cache.get(tone);
  const palette = tone === 'dark' ? { ...LIGHT, ...DARK } : LIGHT;
  const auto = tone !== 'light' && tone !== 'dark';
  const paint = ([k, d]) => ({
    k,
    d,
    stroke: palette[k],
    cls: auto && DARK[k] ? `cc-cm${DARK_KEYS.indexOf(k)}` : undefined,
  });
  const encoded = {
    box: GRID_32.length,
    body: runs(GRID_32, BODY_KEYS).map(paint),
    shut: runs(SHUT_ROWS, BODY_KEYS, SHUT_TOP).map(paint),
    css: auto
      ? `@media(prefers-color-scheme:dark){${DARK_KEYS.map((k, i) => `.cc-cm${i}{stroke:${DARK[k]}}`).join('')}}`
      : '',
  };
  cache.set(tone, encoded);
  return encoded;
}

export default function CoachMascot({ size = 36, tone = 'auto', animated = false, className = '' }) {
  const p = encode(tone);
  const classes = ['cc-mascot', animated && 'cc-mascot--animated', className].filter(Boolean).join(' ');
  const path = ({ k, d, stroke, cls }) => <path key={k} className={cls} stroke={stroke} d={d} />;
  return (
    <svg
      className={classes}
      viewBox={`0 0 ${p.box} ${p.box}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {p.css && <style>{p.css}</style>}
      {p.body.map(path)}
      {animated && p.shut.length > 0 && <g className="cc-mascot-blink">{p.shut.map(path)}</g>}
    </svg>
  );
}
