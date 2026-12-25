// The Black Ops look of the shared results panel. All of the art is drawn by hand below.
const WIDE = 320;
const HIGH = 180;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((n) => (n + 0.5) / 16);

const CSS = `
.cozy-after { --after-accent: #f08a24; --after-on-accent: #14100d; --after-tone: #f08a24; --after-backdrop: #0a0b0c; --after-box: rgba(12, 12, 12, 0.84); --after-text: #f3ede2; --after-dim: #b9b0a1; --after-line: rgba(240, 160, 80, 0.24); --after-button: #221f1b; --after-radius: 0px; --after-font: "Arial Narrow", "Roboto Condensed", "Liberation Sans Narrow", system-ui, sans-serif; --after-title-font: Impact, Haettenschweiler, "Arial Narrow Bold", sans-serif; --after-ours: #a85a12; --after-theirs: #4f5552; display: grid; grid-template: auto minmax(0, 1fr) auto / minmax(0, 400px) minmax(0, 760px); grid-template-areas: "report board" "report ." "report next"; gap: 14px 24px; align-content: stretch; padding: 26px 32px; font-size: 16px; line-height: 1.35; }
.cozy-after[data-result="lost"] { --after-tone: #c8402c; }
.cozy-after[data-result="draw"] { --after-tone: #b9b0a1; }
.cozy-after-art { z-index: 0; }
.cozy-after-art canvas { width: 100%; height: 100%; object-fit: cover; object-position: 60% 100%; image-rendering: pixelated; }
.cozy-after-box { position: relative; z-index: 1; max-width: none; padding: 18px 20px; gap: 11px; }
.cozy-after-box:not(.cozy-after-next, .cozy-after-awards, .cozy-after-board) { grid-area: report; align-self: start; box-sizing: border-box; max-height: 100%; overflow: auto; border-top: 5px solid var(--after-tone); }
.cozy-after h2 { color: var(--after-tone); font-size: 62px; font-weight: 400; line-height: 0.95; letter-spacing: 0.01em; text-transform: uppercase; }
.cozy-after-news { color: var(--after-text); font-size: 17px; }
.cozy-after-highlights { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.cozy-after-highlights > div { padding: 6px 10px 5px; border: 0; background: rgba(240, 150, 60, 0.1); }
.cozy-after-highlights dd { font-size: 27px; font-weight: 400; }
.cozy-after-highlights dt { font-size: 14px; }
.cozy-after dl:not(.cozy-after-highlights) { gap: 5px; }
.cozy-after dl:not(.cozy-after-highlights) div { padding-bottom: 4px; }
.cozy-after dt { flex: none; }
.cozy-after-rank > strong { min-width: 46px; height: 46px; font: 400 26px/1 var(--after-title-font); }
.cozy-after-rank > div { gap: 3px; }
.cozy-after progress { appearance: none; height: 8px; border: 0; background: rgba(255, 255, 255, 0.12); }
.cozy-after progress::-webkit-progress-bar { background: none; }
.cozy-after progress::-webkit-progress-value { background: var(--after-accent); }
.cozy-after progress::-moz-progress-bar { background: var(--after-accent); }
.cozy-after-board { grid-area: board; padding: 0; border: 0; background: none; }
.cozy-after-teams { grid-template-columns: minmax(0, 1fr); gap: 10px; max-height: min(74vh, calc(100vh - 150px)); scrollbar-width: thin; scrollbar-color: var(--after-line) transparent; }
.cozy-after table { background: var(--after-box); font-size: 15px; }
.cozy-after caption b { font-weight: 400; }
.cozy-after caption { padding: 4px 12px; font: 400 20px/1.2 var(--after-title-font); text-transform: uppercase; }
.cozy-after :is(th, td) { width: 76px; padding: 3px 0; }
.cozy-after :is(th, td):first-child { padding-left: 12px; }
.cozy-after :is(th, td):last-child { padding-right: 12px; }
.cozy-after th { background: #1b1916; font-size: 13px; }
.cozy-after tbody tr:nth-child(even) { background: rgba(255, 255, 255, 0.035); }
.cozy-after tbody tr.cozy-after-me { background: rgba(240, 138, 36, 0.2); color: #ffb767; }
.cozy-after td.cozy-after-best { color: #ffb767; }
.cozy-after-next { grid-area: next; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 10px; padding: 0; border: 0; background: none; text-align: right; }
.cozy-after-next p { padding: 4px 10px; background: var(--after-box); }
.cozy-after button { min-height: 46px; padding: 0 22px; font-size: 16px; }
.cozy-after button.cozy-after-play { order: 1; font: 400 24px/1 var(--after-title-font); text-transform: uppercase; }
.cozy-after button:hover:enabled { border-color: var(--after-accent); }
.cozy-after button.cozy-after-play:hover:enabled { filter: brightness(1.12); }
.bo1-medals { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px 12px; margin: 0; padding: 0; list-style: none; font-size: 15px; line-height: 1.15; }
.bo1-medals li { display: flex; align-items: center; gap: 8px; min-width: 0; }
.bo1-medals canvas { flex: none; width: 26px; height: 26px; image-rendering: pixelated; }
.bo1-medals b { color: var(--after-accent); }
.bo1-medals .more { color: var(--after-dim); }
@media (min-width: 1700px) and (min-height: 950px) { .cozy-after { align-content: center; justify-content: center; grid-template-columns: 480px 940px; } .cozy-after-box { zoom: 1.2; } }
@media (max-width: 900px) {
  .cozy-after { grid-template: none / minmax(0, 1fr); grid-template-areas: "report" "next" "board"; align-content: start; padding: 14px; }
  .cozy-after-box:not(.cozy-after-next, .cozy-after-awards, .cozy-after-board) { overflow: visible; }
  .cozy-after h2 { font-size: 46px; }
  .cozy-after-teams { max-height: none; }
  .cozy-after :is(th, td) { width: 54px; }
}
@media (max-height: 640px) and (min-width: 901px) {
  .cozy-after { padding: 10px 16px; gap: 8px 14px; }
  .cozy-after-box:not(.cozy-after-next, .cozy-after-awards, .cozy-after-board) { padding: 10px 14px; gap: 7px; }
  .cozy-after h2 { font-size: 40px; }
  .cozy-after button { min-height: 40px; }
}
`;

const ZOMBIES_CSS = `${CSS}
.cozy-after { --after-tone: #d5392b; --after-accent: #e9a23b; --after-line: rgba(200, 80, 60, 0.3); --after-ours: #7d1f18; }
.cozy-after-highlights > div { background: rgba(210, 70, 50, 0.13); }
.cozy-after tbody tr.cozy-after-me { background: rgba(213, 57, 43, 0.2); }
.cozy-after-art canvas { object-position: 80% 100%; }
`;

function picture(wide, high, paint) {
  const canvas = document.createElement('canvas');
  canvas.width = wide;
  canvas.height = high;
  const ctx = canvas.getContext('2d');
  if (ctx) paint(ctx);
  return canvas;
}

const mix = (from, to, part) => from.map((value, i) => value + (to[i] - value) * part);
const rgb = (colour) => `rgb(${colour.map(Math.round).join(' ')})`;

// Fills a box pixel by pixel. `light` says how bright each pixel is from 0 to 1, in a few dithered steps.
function shade(ctx, [left, top, wide, high], tones, light) {
  for (let y = top; y < top + high; y += 1) {
    for (let x = left; x < left + wide; x += 1) {
      const level = Math.max(0, Math.min(0.999, light(x, y))) * (tones.length - 1);
      const step = Math.floor(level) + (level % 1 > BAYER[(y % 4) * 4 + (x % 4)] ? 1 : 0);
      ctx.fillStyle = tones[step];
      ctx.fillRect(x, y, 1, 1);
    }
  }
}

function sprite(ctx, rows, colours, left, top) {
  rows.forEach((row, y) => [...row].forEach((key, x) => {
    if (!colours[key]) return;
    ctx.fillStyle = colours[key];
    ctx.fillRect(left + x, top + y, 1, 1);
  }));
}

// The same picture on every visit.
function dice(seed) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

const CHAIR = [
  '......oooooooooooo......',
  '.....ohhhhhhhhhhhho.....',
  '.....ohmmmmmmmmmmdo.....',
  '.....ohmmmmmmmmmmdo.....',
  '.....ohmmmmmmmmmmdo.....',
  '.....ossssssssssssso....',
  '.....ohmmmmmmmmmmdo.....',
  '.....ohmmmmmmmmmmdo.....',
  '.....ohmmmmmmmmmmdo.....',
  '.....ohddddddddddo......',
  '......oo..oooo..oo......',
  '......o....oo....o......',
  '.oooooo....oo....oooooo.',
  'ohhhhhho..oooo..ohhhhhho',
  'osshhsso.ohhhho.osshhsso',
  'odddddooohhhhhhooodddddo',
  '.oooo.ohhmmmmmmhho.oooo.',
  '..oo.ohmmmmmmmmmmdo.oo..',
  '..oo.oddddddddddddo.oo..',
  '..oo..oooooooooooo..oo..',
  '..oo..oo........oo..oo..',
  '..oo..oo........oo..oo..',
  '..oo.ossssssssssso..oo..',
  '..oo..oo........oo..oo..',
  '..oo..oo........oo..oo..',
  '..oo..oo........oo..oo..',
  '..oo..oo........oo..oo..',
  '.oooo.ooo......ooo.oooo.',
];

const DIGITS = {
  0: 'xxxx.xx.xx.xxxx', 1: '.x.xx..x..x.xxx', 2: 'xxx..xxxxx..xxx', 3: 'xxx..xxxx..xxxx', 4: 'x.xx.xxxx..x..x',
  5: 'xxxx..xxx..xxxx', 6: 'xxxx..xxxx.xxxx', 7: 'xxx..x..x..x..x', 8: 'xxxx.xxxxx.xxxx', 9: 'xxxx.xxxx..xxxx',
};

function digit(ctx, value, left, top) {
  [...DIGITS[value]].forEach((key, i) => { if (key === 'x') ctx.fillRect(left + (i % 3), top + Math.floor(i / 3), 1, 1); });
}

// What each screen on the wall shows: the numbers, a crossed-out file, a coastline or noise.
const SCREENS = [
  (ctx, x, y, next) => { for (let row = 0; row < 3; row += 1) for (let i = 0; i < 6; i += 1) digit(ctx, Math.floor(next() * 10), x + 2 + i * 5, y + 2 + row * 7); },
  (ctx, x, y, next) => { for (let row = 0; row < 7; row += 1) ctx.fillRect(x + 3, y + 2 + row * 3, 8 + next() * 20, row % 3 === 1 ? 2 : 1); },
  (ctx, x, y, next) => {
    let edge = 9;
    for (let i = 1; i < 31; i += 1) {
      edge = Math.max(3, Math.min(19, edge + Math.round(next() * 4 - 2)));
      ctx.fillRect(x + i, y + edge, 1, 1);
      if (i % 5 === 0) ctx.fillRect(x + i, y + edge + 3, 1, 19 - edge > 3 ? 2 : 0);
    }
  },
  (ctx, x, y, next) => { for (let i = 0; i < 90; i += 1) ctx.fillRect(x + 1 + Math.floor(next() * 30), y + 1 + Math.floor(next() * 21), 1 + Math.floor(next() * 3), 1); },
];

function interrogationRoom(ctx) {
  const next = dice(1968);
  const [night, wall, warm] = [[8, 9, 10], [27, 29, 28], [92, 60, 30]];
  const lamp = 214;
  shade(ctx, [0, 0, WIDE, 132], [0, 0.17, 0.34, 0.5, 0.67, 0.84, 1].map((part) => rgb(mix(night, wall, part))), (x, y) => 0.75 - Math.abs(x - lamp) / 330 - Math.abs(y - 70) / 260);
  const floor = [0, 0.08, 0.17, 0.28, 0.4, 0.54, 0.7, 0.85, 1].map((part) => rgb(mix(night, warm, part)));
  shade(ctx, [0, 132, WIDE, 48], floor, (x, y) => 0.95 - Math.hypot((x - lamp) / 105, (y - 158) / 30));

  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 8; column += 1) {
      const [x, y] = [5 + column * 40, 6 + row * 32];
      if (next() < 0.12) continue;
      ctx.fillStyle = '#050606';
      ctx.fillRect(x - 2, y - 2, 36, 28);
      const kind = Math.floor(next() * SCREENS.length);
      const amber = next() < 0.55;
      const near = 1 - Math.min(1, Math.abs(x + 16 - lamp) / 260);
      const glow = amber ? [150, 82, 26] : [70, 92, 84];
      ctx.fillStyle = rgb(mix(night, glow, 0.2 + near * 0.14));
      ctx.fillRect(x, y, 32, 23);
      ctx.fillStyle = rgb(mix(night, glow, 0.55 + near * 0.35));
      SCREENS[kind](ctx, x, y, next);
      ctx.fillStyle = 'rgb(0 0 0 / 0.22)';
      for (let line = 0; line < 23; line += 2) ctx.fillRect(x, y + line, 32, 1);
    }
  }

  // The lamp and its light: a few soft cones inside each other.
  for (const [spread, alpha] of [[1, 0.05], [0.74, 0.05], [0.48, 0.06], [0.24, 0.06]]) {
    ctx.fillStyle = `rgb(255 190 110 / ${alpha})`;
    for (let y = 42; y < 158; y += 1) {
      const reach = Math.round((8 + (y - 42) * 0.52) * spread);
      ctx.fillRect(lamp - reach, y, reach * 2, 1);
    }
  }
  ctx.fillStyle = '#050606';
  ctx.fillRect(lamp - 1, 0, 2, 32);
  for (let i = 0; i < 9; i += 1) ctx.fillRect(lamp - 3 - i, 31 + i, 6 + i * 2, 1);
  ctx.fillStyle = '#ffd89a';
  ctx.fillRect(lamp - 7, 40, 14, 2);

  ctx.fillStyle = 'rgb(0 0 0 / 0.5)';
  ctx.fillRect(lamp - 18, 157, 40, 3);
  ctx.fillRect(lamp - 12, 160, 40, 2);
  sprite(ctx, CHAIR, { o: '#0a0908', h: '#8a6238', m: '#57402a', d: '#37291c', s: '#c98d45' }, lamp - 12, 130);
  // Cables from the chair to the wall.
  ctx.fillStyle = '#080808';
  for (let i = 0; i < 74; i += 1) ctx.fillRect(lamp - 14 - i, 158 - Math.round(Math.sin(i / 23) * 7) + Math.round(i / 14), 2, 1);
}

const DEAD = [
  [
    '......ooo.......', '.....ooooo......', '.....oeoeo......', '.....ooooo......', '......ooo.......', '....ooooooo.....', '...ooooooooooooo', '...ooooooooooooo',
    '...oo.oooo......', '...oo.oooo......', '...oo.oooo......', '...oo.ooooo.....', '....o.ooooo.....', '......oo.oo.....', '......oo.oo.....', '.....oo..oo.....', '.....oo...oo....', '.....oo...oo....', '....ooo...ooo...',
  ],
  [
    '.......ooo......', '......ooooo.....', '......oeoeo.....', '......ooooo.....', '....oo.ooo......', '...ooooooooo....', '..ooooooooooo...', '..oo.oooooo.oo..',
    '..oo.oooooo.oo..', '..oo.ooooo...oo.', '..oo.ooooo...oo.', '..oo.ooooo....o.', '...o.ooooo......', '.....oo.oo......', '.....oo.ooo.....', '....oo...oo.....', '....oo...oo.....', '...ooo..ooo.....', '...oo...ooo.....',
  ],
];

function foggyNight(ctx) {
  const next = dice(115);
  const moon = [236, 48];
  shade(ctx, [0, 0, WIDE, HIGH], ['#07090c', '#0a0d11', '#0d1116', '#12161b', '#161b20', '#1d2123', '#232625', '#2d2b28', '#38302a'], (x, y) => 0.86 - Math.hypot(x - moon[0], (y - moon[1]) * 1.15) / 210);
  shade(ctx, [moon[0] - 24, moon[1] - 24, 48, 48], ['#07090c00', '#a8936c', '#b8a27a', '#c5b185', '#d0bc8f', '#d9c597', '#e2d1a5', '#e8dab1', '#ece0ba'], (x, y) => {
    const far = Math.hypot(x - moon[0], y - moon[1]);
    if (far > 22) return 0;
    const pit = [[-7, -6, 5], [6, 4, 7], [-3, 10, 4], [9, -10, 3]].some(([px, py, size]) => Math.hypot(x - moon[0] - px, y - moon[1] - py) < size);
    return 0.95 - far / 90 - (pit ? 0.3 : 0);
  });

  ctx.fillStyle = '#06080a';
  const branch = (x, y, angle, length) => {
    if (length < 4) return;
    const [dx, dy] = [Math.cos(angle), Math.sin(angle)];
    for (let i = 0; i < length; i += 1) ctx.fillRect(Math.round(x + dx * i), Math.round(y + dy * i), length > 22 ? 4 : length > 12 ? 2 : 1, length > 12 ? 2 : 1);
    for (const turn of [-0.35 - next() * 0.4, 0.3 + next() * 0.45]) branch(x + dx * length, y + dy * length, angle + turn, length * (0.62 + next() * 0.14));
  };
  branch(292, 150, -1.65, 40);
  branch(150, 150, -1.45, 34);

  const ground = (x) => 146 + Math.round(Math.sin(x / 31) * 3 + Math.sin(x / 11) * 1.4);
  for (let x = 0; x < WIDE; x += 1) ctx.fillRect(x, ground(x), 1, HIGH);
  const fog = (top, high, strength) => {
    for (let y = top; y < top + high; y += 1) {
      const thick = strength * Math.sin(((y - top) / high) * Math.PI);
      for (let x = 0; x < WIDE; x += 4) {
        ctx.fillStyle = `rgb(150 128 96 / ${(thick * (0.72 + 0.28 * Math.sin(x / 27 + Math.floor(y / 3) / 3))).toFixed(3)})`;
        ctx.fillRect(x, y, 4, 1);
      }
    }
  };
  fog(112, 46, 0.2);
  for (const [x, kind, drop] of [[132, 1, 4], [166, 0, 6], [190, 1, 2], [222, 0, 7], [252, 1, 5], [283, 0, 3]]) {
    sprite(ctx, DEAD[kind], { o: '#040506', e: '#ff9a2e' }, x, ground(x) - 19 + drop);
  }
  fog(142, 30, 0.2);

  // Boards across the window this is seen through.
  const plank = (y, lean) => {
    for (let x = 0; x < WIDE; x += 1) {
      const top = y + Math.round(x * lean);
      ctx.fillStyle = '#0a0807';
      ctx.fillRect(x, top, 1, 15);
      ctx.fillStyle = (x * 7 + top) % 23 < 15 ? '#2b1f17' : '#241a13';
      ctx.fillRect(x, top + 1, 1, 12);
      ctx.fillStyle = '#3a2a1e';
      ctx.fillRect(x, top + 1, 1, 1);
    }
  };
  plank(166, 0.012);
  plank(-6, -0.01);
}

const MEDAL = [
  '..rrrr.rrrr..',
  '..rrrr.rrrr..',
  '...rrr.rrr...',
  '....rr.rr....',
  '...ooooooo...',
  '..oggggggdo..',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '..ogggggddo..',
  '...ooooooo...',
];
const MARKS = {
  skull: ['.xxx.', 'xxxxx', 'x.x.x', 'xxxxx', '.x.x.'],
  sight: ['..x..', '..x..', 'xx.xx', '..x..', '..x..'],
  blade: ['....x', '...xx', '..xx.', 'xxx..', '.x...'],
  star: ['..x..', '..x..', 'xxxxx', '.xxx.', '.x.x.'],
  flag: ['xxxx.', 'xxxxx', 'xxxx.', 'x....', 'x....'],
  bomb: ['...xx', '..x..', '.xxx.', 'xxxxx', '.xxx.'],
  plane: ['..x..', '..x..', 'xxxxx', '..x..', '.xxx.'],
  cross: ['..x..', '..x..', 'xxxxx', '..x..', '..x..'],
};
const RIBBONS = { skull: '#a5301f', sight: '#d98324', blade: '#7b7f86', star: '#e3b53c', flag: '#3f7a5b', bomb: '#c2551f', plane: '#3f6b94', cross: '#8a6fb0' };
const MOST_MEDALS = 8;

// The medals of one match, the shown number first and what does not fit counted at the end.
export function medalRow(medals) {
  const list = document.createElement('ul');
  list.className = 'bo1-medals';
  list.setAttribute('aria-label', 'Medals');
  const fits = medals.length > MOST_MEDALS ? MOST_MEDALS - 1 : MOST_MEDALS;
  for (const { label, art, count } of medals.slice(0, fits)) {
    const item = document.createElement('li');
    const icon = picture(13, 13, (ctx) => {
      sprite(ctx, MEDAL, { r: RIBBONS[art], o: '#3a2508', g: '#e9b34a', d: '#b27b22' }, 0, 0);
      sprite(ctx, MARKS[art], { x: '#4a2d08' }, 4, 6);
    });
    icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.append(label);
    if (count > 1) name.append(' ', Object.assign(document.createElement('b'), { textContent: `×${count}` }));
    item.append(icon, name);
    list.append(item);
  }
  const rest = medals.slice(fits).reduce((sum, { count }) => sum + count, 0);
  if (rest) list.append(Object.assign(document.createElement('li'), { className: 'more', textContent: `and ${rest} more` }));
  return list;
}

export const matchLook = () => ({ theme: { css: CSS, art: picture(WIDE, HIGH, interrogationRoom) } });
export const zombiesLook = () => ({ theme: { css: ZOMBIES_CSS, art: picture(WIDE, HIGH, foggyNight) } });
