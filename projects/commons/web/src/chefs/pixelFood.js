// The poke game's pixel art, drawn a rectangle at a time on a small canvas that CSS scales up.
// The food is cut open: each pixel takes its color from the temperature at its depth, and two
// neighboring colors are dithered together, so you watch the heat move in.
import { ART, GLYPHS, PAL } from '../sousvide/Sprites.jsx';

export const W = 120;
export const H = 92;
export const FPS = 8;
const FLOOR = 77; // where the sneakers stand

const INK = '#2b1d1a';
const C = {
  o: INK, w: '#ffffff', l: '#3fa1e0', e: '#23679a', y: '#ffc531', g: '#c98a11', a: '#f2662a', p: '#ff6b9a', m: '#8f2340',
  s: '#a9b4b8', d: '#6e7b7e', i: '#bfe6f5', f: '#f6e6cc', c: '#8a6f5a', k: '#5e4a3c', r: '#c4344a', n: '#58b72a', z: '#3a7d1a',
};
const WALL = '#e7dcc5';
const TILE = '#dccfb4';
const WOOD = '#694b36';
const PLANK = '#5a3f2d';
const EDGE = '#8a6448';
const IRON = '#2d2422';
const SHINE = '#57463f';

// [°C, color] stops, coolest first.
const FISH = [[4, '#f2859c'], [35, '#f7a8a8'], [48, '#fbcfc0'], [57, '#fff3e0'], [72, '#ffe0a0'], [95, '#f0ae52']];
const FISH_SKIN = [[30, '#3fa1e0'], [60, '#8fb9a8'], [80, '#f0b048'], [110, '#d37a26']];
const STEAK = [[-16, '#9fd8f5'], [-4, '#bfe6f5'], [0, '#a8283f'], [30, '#c4344a'], [50, '#e0566a'], [57, '#ee8f92'], [64, '#c99a82'], [75, '#9a6a4c'], [100, '#6b412a']];
const FAT = [[40, '#f6e6cc'], [70, '#efcf95'], [110, '#d9a050']];
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

export function dither(stops, c, x, y) {
  const i = stops.findIndex(([at]) => c <= at);
  if (i === 0) return stops[0][1];
  if (i < 0) return stops.at(-1)[1];
  const [lo, a] = stops[i - 1];
  const [hi, b] = stops[i];
  return ((c - lo) / (hi - lo) - 0.5) * 1.5 + 0.5 > (BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16 ? b : a;
}

const SPRITES = {
  eye: ['.ooo.', 'owwoo', 'owwoo', 'owooo', 'ooooo', 'ooooo', 'oollo', 'oollo', '.ooo.'],
  blink: ['.....', '.....', '.....', '.....', 'o...o', '.ooo.'],
  sleep: ['.....', '.....', '.....', '.....', '.....', 'o...o', '.ooo.'],
  smile: ['oooooo', 'ompppo', '.oppo.', '..oo..'],
  nap: ['.oo.', 'ommo', '.oo.'],
  cheer: ['oooooooo', 'ommmmmmo', 'ompppmmo', '.opppmo.', '..oooo..'],
  yell: ['.oooo.', 'ommmmo', 'ommmmo', 'omppmo', '.oooo.'],
  ow: ['oo...', '.oo..', '..oo.', '.oo..', 'oo...'],
  shades: ['oooooooooooooooooooooo', 'oowwoooooo..oowwoooooo', 'ooowwooooo..ooowwooooo', '.ooowwoooo..oooowwooo.', '.ooooooooo..ooooooooo.', '..ooooooo....ooooooo..'],
  shoe: ['...ooooo....', '..olllllooo.', '.olwwllllllo', '.ollllwwlllo', '.olllllwwllo', 'owwwwwwwwwwo', '.oooooooooo.'],
  tail: ['.ooo.......', 'obbboo.....', 'obbbbboo...', '.obbBbbboo.', '..obbBbbbbo', '...obbbbbbo', '..obbBbbbbo', '.obbBbbboo.', 'obbbbboo...', 'obbboo.....', '.ooo.......'],
  fin: ['....ooo....', '..oobbboo..', '.obbBbBbbo.', 'obbBbBbBbbo'],
  flipper: ['.ooooo..', 'obbbbboo', 'obBbBbbo', 'obbbbbo.', '.ooooo..'],
  hand: ['..oooo.', '.offffo', 'offfffo', 'offfffo', 'offfffo', '.offfo.', '..ooo..'],
  cap: ['..........ooo.', '....oooooollo.', '..oolllllloooo', '.olllllllo.owo', '.olllllllo.ooo', 'owwwwwwwwwo...', '.ooooooooo....'],
  ice: ['...o...', '..owo..', '.owiio.', '.owiio.', 'owiiiio', 'owiiiio'],
  cat: ['.........o...o', '........oco.oco', '........occccco', '........ccoccoc', '..ooooooccccccc', '.occcccccccpcco', 'occcccccccccco.', 'occkccccccccco.', 'occkkccccckkco.', '.oooooooooooo..'],
  plant: ['..n.n...', '.nnnnn.n', 'n.znz.nn', '..znzn..', '.aaaaaa.', '.oaaaao.', '..aaaa..'],
  star: ['..y..', '.yyy.', 'yyyyy', '.yyy.', '..y..'],
};

export const painter = (ctx) => (x, y, w, h, color) => { ctx.fillStyle = color; ctx.fillRect(Math.round(x), Math.round(y), w, h); };

export function stamp(px, name, x, y, { flip = false, colors = C } = {}) {
  SPRITES[name].forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      const color = colors[row[i]] ?? C[row[i]];
      if (color) px(x + (flip ? row.length - 1 - i : i), y + j, 1, 1, color);
    }
  });
}

// The sous vide page's sprites as extras: a face, two sneakers and a bob.
function extra(px, name, x, y, tick) {
  const rows = ART[name];
  const top = y - rows.length - 2 - (tick % 4 < 2 ? 0 : 1);
  const step = tick % 4 < 2 ? 1 : 0;
  const middle = x + Math.floor(rows[0].length / 2);
  px(middle - 5, y - 3 + step, 4, 2, C.l); px(middle - 5, y - 1, 4, 1, INK);
  px(middle + 2, y - 2 - step, 4, 2, C.l); px(middle + 2, y - 1, 4, 1, INK);
  rows.forEach((row, j) => [...row].forEach((key, i) => { if (PAL[key]) px(x + i, top + j, 1, 1, PAL[key]); }));
  const eyes = top + Math.floor(rows.length / 2) - 2;
  for (const dx of [-3, 2]) { px(middle + dx, eyes, 2, 4, INK); px(middle + dx, eyes, 1, 1, C.w); }
  px(middle - 1, eyes + 4, 2, 1, INK);
  px(middle - 6, eyes + 3, 2, 1, C.p); px(middle + 4, eyes + 3, 2, 1, C.p);
}
const CAST = ['ribeye', 'ice', 'filet', 'flame', 'ribeye-bone', 'pot', 'strip'];
// Every 11 seconds somebody runs past on a side quest.
export function parade(px, tick, y) {
  const run = tick % 88;
  if (run < 48) extra(px, CAST[Math.floor(tick / 88) % CAST.length], -18 + run * 3, y, tick);
}

// Half the food's height in art pixels. Exaggerated, so each eighth of an inch is a row or two.
export const half = (mm) => Math.round(11 + mm * 0.31);
const at = (layers, rho) => {
  const k = Math.min(layers.length - 1, Math.max(0, rho * layers.length - 0.5));
  const i = Math.floor(k);
  return layers[i] + ((layers[i + 1] ?? layers[i]) - layers[i]) * (k - i);
};

const MARBLING = [[-0.55, -0.35, 5], [-0.38, 0.5, 6], [0.3, 0.55, 7], [0.5, -0.45, 4], [-0.05, -0.62, 5], [0.62, 0.12, 3], [-0.72, 0.12, 3]];

// Each sneaker's [forward, up] through the four frames of a run.
const STRIDE = [[7, 2], [0, 5], [-7, 2], [0, 0]];

// One character, its sneakers on `floor`. `squash` is how many rows a poke has flattened it by.
// `stride` is the frame of its run, 0 to 3.
export function drawFood(px, { food, mm, layers, mood = 'idle', tick = 0, squash = 0, cx = W / 2, floor = FLOOR, wide = 28, asleep = false, dance = null, stride = null }) {
  const steak = food === 'steak';
  const icy = layers[0] < -1;
  const hop = dance === 1 || dance === 3 ? 5 : stride === 0 || stride === 2 ? 2 : 0;
  const ry = Math.max(9, half(mm) - squash + (tick % 12 < 6 ? 0 : -1));
  const rx = wide + Math.round(squash / 2);
  const shiver = icy && mood !== 'shock' && tick % 4 === 1 ? 1 : 0;
  const x0 = Math.round(cx) + shiver + (dance === null ? 0 : [-7, 0, 7, 0][dance]);
  const cy = floor - 5 - hop - ry;
  const outer = layers.at(-1);
  const skin = { b: dither(FISH_SKIN, outer, 0, 0), B: outer > 60 ? C.a : C.e };
  const wag = tick % 4 < 2 ? 0 : 1;

  if (stride === null) {
    stamp(px, 'shoe', x0 - 17, floor - 6 - (dance === 2 ? 4 : hop), { flip: true });
    stamp(px, 'shoe', x0 + 5, floor - 6 - (dance === 0 ? 4 : hop));
  } else {
    const [backX, backUp] = STRIDE[stride];
    const [frontX, frontUp] = STRIDE[(stride + 2) % 4];
    stamp(px, 'shoe', x0 - 13 + backX, floor - 6 - backUp);
    stamp(px, 'shoe', x0 + 3 + frontX, floor - 6 - frontUp);
  }
  if (!steak) {
    stamp(px, 'tail', x0 - rx - 7, cy - 5 - wag, { colors: skin });
    stamp(px, 'fin', x0 - 9, cy - ry - 2, { colors: skin });
  } else {
    const up = dance === null ? 0 : 12;
    stamp(px, 'hand', x0 - rx - 4, cy + 1 + wag - (dance === 0 ? 0 : up));
    stamp(px, 'hand', x0 + rx - 3, cy + 3 - wag - (dance === 2 ? 0 : up), { flip: true });
  }

  // Round and puffy. A steak's top slopes down to one side; a
  // fish narrows to its tail.
  const slope = (x) => (steak ? 1 - 0.16 * Math.max(0, x / rx) : 1 - 0.28 * Math.max(0, -x / rx) ** 1.5);
  const depth = (x, y, trim) => (Math.abs(x / (rx - trim)) ** 2.2
    + Math.abs(y / ((ry - trim) * (steak && y > 0 ? 1 : slope(x)))) ** 2.2) ** (1 / 2.2);
  const rho = (x, y) => depth(x, y, 0);
  const rim = steak ? 4 : 3;
  for (let y = -ry; y <= ry; y++) {
    for (let x = -rx; x <= rx; x++) {
      if (rho(x, y) > 1) continue;
      const X = x0 + x;
      const Y = cy + y;
      const edge = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => rho(x + dx, y + dy) > 1);
      const inner = depth(x, y, rim);
      let color;
      if (edge) color = INK;
      else if (inner > 1) color = dither(steak ? FAT : FISH_SKIN, outer, X, Y);
      else color = dither(steak ? STEAK : FISH, at(layers, inner), X, Y);
      px(X, Y, 1, 1, color);
    }
  }
  px(x0 + Math.round(rx * (steak ? -0.42 : 0.1)), cy - ry + 2, Math.round(rx * 0.3), 1, C.w); // the shine on top
  if (steak) for (const [mx, my, n] of MARBLING) px(x0 + mx * (rx - 6), cy + my * (ry - 4) * slope(mx * rx), n, 1, icy && Math.hypot(mx, my) < 0.7 ? C.w : C.f);
  else {
    for (const [sx, sy] of [[-24, 0], [-19, -4], [-19, 4], [-14, 0], [-14, -7], [-14, 7]]) {
      if (Math.abs(sy) < ry - 5) { px(x0 + sx, cy + sy - 1, 1, 3, C.a); px(x0 + sx - 1, cy + sy, 1, 1, C.a); }
    }
    stamp(px, 'flipper', x0 - 10, cy + Math.round(ry * 0.3) + wag, { colors: skin });
  }
  if (icy && steak) [[-20, -3], [-3, -5], [14, -3]].forEach(([ix, iy], k) => {
    stamp(px, 'ice', x0 + ix, cy - Math.round(ry * slope(ix + 3)) + iy);
    if ((tick + k * 5) % 16 < 2) px(x0 + ix + 3, cy - Math.round(ry * slope(ix + 3)) + iy - 2, 1, 1, C.w);
  });

  const fx = x0 + (steak ? 0 : 9);
  const fy = cy - 2 - Math.round(ry * 0.1);
  for (const dx of [-16, 11]) { px(fx + dx + 1, fy + 3, 4, 1, C.p); px(fx + dx, fy + 4, 6, 2, C.p); px(fx + dx + 1, fy + 6, 4, 1, C.p); }
  if (mood === 'shock') {
    stamp(px, 'ow', fx - 10, fy - 3);
    stamp(px, 'ow', fx + 6, fy - 3, { flip: true });
    stamp(px, 'yell', fx - 3, fy + 3 + (tick % 2));
  } else {
    const eye = asleep ? 'sleep' : tick % 32 === 30 ? 'blink' : 'eye';
    stamp(px, eye, fx - 9, fy - 6);
    stamp(px, eye, fx + 4, fy - 6);
    if (asleep) stamp(px, 'nap', fx - 2, fy + 4);
    else if (dance !== null) stamp(px, 'cheer', fx - 4, fy + 4);
    else stamp(px, 'smile', fx - 3, fy + 4);
  }
  return { fx, fy, cy, ry, x0 };
}

function kitchen(px, tick, wall = WALL, tile = TILE) {
  px(0, 0, W, 66, wall);
  for (let y = 0; y < 66; y += 8) for (let x = (y / 8) % 2 ? 4 : 0; x < W; x += 8) px(x, y, 4, 4, tile);
  // A window with a cloud going by.
  px(91, 20, 25, 25, INK); px(92, 21, 23, 23, C.f); px(94, 23, 19, 19, C.i);
  const cloud = 90 + (Math.floor(tick / 6) % 30);
  for (const [dx, dy, n] of [[2, 0, 4], [0, 1, 8], [1, 2, 7]]) {
    const from = Math.max(94, cloud + dx);
    const to = Math.min(113, cloud + dx + n);
    if (to > from) px(from, 28 + dy, to - from, 1, C.w);
  }
  px(94, 39, 19, 3, C.n); px(103, 23, 1, 19, C.f); px(94, 32, 19, 1, C.f);
  // A shelf: a plant and two jars.
  px(3, 40, 27, 3, INK); px(4, 40, 25, 2, EDGE);
  stamp(px, 'plant', 4, 33);
  px(14, 33, 6, 7, INK); px(15, 34, 4, 5, C.y); px(22, 31, 6, 9, INK); px(23, 32, 4, 7, C.a);
  px(0, 66, W, H - 66, WOOD); px(0, 66, W, 2, EDGE);
  for (let y = 74; y < H; y += 8) px(0, y, W, 1, PLANK);
}

export function cat(px, x, y, tick, awake) {
  stamp(px, 'cat', x, y);
  if (!awake) {
    px(x + 10, y + 3, 1, 1, C.k); px(x + 13, y + 3, 1, 1, C.k);
    const z = Math.floor(tick / 3) % 6;
    px(x + 16, y - z, 3, 1, INK); px(x + 17, y - z + 1, 1, 1, INK); px(x + 16, y - z + 2, 3, 1, INK);
  }
}

function flames(px, from, to, base, tick) {
  for (let x = from; x < to; x += 4) {
    const h = 3 + ((x * 7 + tick * 5) % 4);
    px(x, base - h, 3, h, C.a); px(x + 1, base - h - 1, 1, 1, C.a); px(x + 1, base - h + 2, 1, h - 2, C.y);
  }
}

const SCENES = {
  set(px, tick) { kitchen(px, tick); parade(px, tick, 74); cat(px, 96, 79, tick, false); },
  oven(px, tick) {
    px(0, 0, W, H, '#4a1f1c');
    const glow = [[20, '#4a1f1c'], [60, '#7a2a1c'], [100, '#b5421f'], [130, C.a]];
    for (let y = 8; y < 86; y += 2) for (let x = 6; x < W - 6; x += 2) {
      px(x, y, 2, 2, dither(glow, y * 1.25 + (tick % 8 < 4 ? 0 : 3), x / 2, y / 2));
    }
    px(0, 0, W, 5, C.d); px(0, H - 6, W, 6, C.d); px(0, 0, 5, H, C.d); px(W - 5, 0, 5, H, C.d);
    px(5, 5, W - 10, 1, INK); px(5, H - 7, W - 10, 1, INK); px(5, 5, 1, H - 11, INK); px(W - 6, 5, 1, H - 11, INK);
    px(1, 1, W - 2, 1, C.s); px(1, 1, 1, H - 2, C.s);
    for (let x = 10; x < W - 10; x += 2) px(x, (x / 2) % 4 < 2 ? 8 : 10, 2, 2, (x + tick) % 10 < 5 ? C.y : C.a);
    for (let i = 0; i < 9; i++) { // embers
      const y = 74 - ((tick * 2 + i * 17) % 60);
      px(10 + ((i * 37) % 100) + (Math.floor((tick + i) / 3) % 2), y, 1, 1, i % 2 ? C.y : '#ff9d5c');
    }
    px(6, 81, W - 12, 1, C.s); px(6, 82, W - 12, 1, INK); // the rack, and the pan on it
    for (let x = 12; x < W - 8; x += 9) px(x, 83, 1, 2, C.s);
    px(14, 76, 92, 5, INK); px(15, 77, 90, 3, C.d); px(15, 77, 90, 1, C.s);
  },
  pan(px, tick) {
    kitchen(px, tick);
    parade(px, tick, 70);
    px(0, 84, W, 8, INK); px(0, 85, W, 1, C.d);
    flames(px, 24, 96, 86, tick);
    px(100, 72, 20, 4, INK); px(101, 73, 19, 1, SHINE);
    px(13, 70, 90, 11, INK); px(15, 81, 86, 1, INK); px(14, 71, 88, 2, SHINE); px(14, 73, 88, 7, IRON);
  },
  rest(px, tick) { // nap time
    const sky = [[0, '#4b3f8f'], [30, '#7a5cc0'], [60, '#c98be0'], [80, '#ffb7d9']];
    for (let y = 0; y < 72; y += 2) for (let x = 0; x < W; x += 2) px(x, y, 2, 2, dither(sky, y, x / 2, y / 2));
    for (let i = 0; i < 14; i++) if ((tick + i * 5) % 24 > 3) px((i * 43) % W, (i * 19) % 52, 1, 1, i % 3 ? C.w : C.y);
    for (let y = -7; y <= 7; y++) for (let x = -7; x <= 7; x++) if (x * x + y * y < 50 && (x - 4) ** 2 + (y + 2) ** 2 > 36) px(16 + x, 25 + y, 1, 1, '#ffe38a');
    px(0, 70, W, H - 70, '#8e6bd1'); px(0, 70, W, 2, '#b79af0');
    for (let x = 4; x < W; x += 12) px(x + ((x / 4) % 2) * 3, 84, 5, 2, '#7a5cc0');
    extra(px, 'ribeye', 2, 74, 0); cat(px, 101, 66, tick, false);
    px(20, 74, 80, 9, INK); px(21, 75, 78, 7, '#ff9fca'); px(21, 75, 78, 2, '#ffd3e6'); px(21, 80, 78, 2, '#d6518d');
  },
  end(px, tick) {
    for (let y = 0; y < H; y += 2) {
      let from = 0;
      let last = null;
      for (let x = 0; x <= W; x += 2) { // a turning sunburst, in runs
        const ray = x < W ? Math.floor(((Math.atan2(y - 50, x - 60) / Math.PI + 1) * 8 + tick / 10)) % 2 : null;
        if (ray !== last) { if (last !== null) px(from, y, x - from, 2, last ? '#ffa8d2' : '#c79bf2'); from = x; last = ray; }
      }
    }
    const friends = ['ribeye-bone', 'ice', 'pot', 'filet'];
    friends.forEach((name, i) => {
      const x = [1, 9, 97, 102][i];
      const y = [76, 42, 42, 76][i];
      if (y < 76) { px(x - 2, y, 16, 4, C.w); px(x + 1, y - 2, 9, 2, C.w); px(x, y + 4, 12, 1, '#e6d4ff'); } // a cloud
      extra(px, name, x, y - (Math.floor(tick / 3) % 2 === i % 2 ? 3 : 0), tick);
    });
    px(0, 76, W, 16, INK); px(0, 77, W, 15, C.y); px(0, 77, W, 2, '#ffe38a'); px(0, 86, W, 6, C.g);
    for (const x of [18, 57, 96]) stamp(px, 'star', x, 81, { colors: { y: C.w } });
  },
};

// In front of the food: what hides its sneakers, and what comes off it.
const OVER = {
  pan(px, tick) {
    px(13, 75, 90, 1, INK); px(14, 76, 88, 1, SHINE); px(14, 77, 88, 3, IRON);
    for (let i = 0; i < 8; i++) { // spatter
      const t = (tick + i * 3) % 7;
      px(18 + ((i * 29) % 82), 73 - t * (4 - t * 0.5), 1, 1, i % 2 ? C.y : C.w);
    }
    steam(px, tick, [22, 98]);
  },
  end(px, tick) {
    for (let i = 0; i < 26; i++) {
      const y = (tick * 2 + i * 23) % (H + 6);
      px(((i * 41) % W) + (Math.floor((tick + i) / 2) % 3), y, 2, (tick + i) % 4 < 2 ? 2 : 1, [C.y, C.n, C.a, C.p, C.w][i % 5]);
    }
  },
};
function steam(px, tick, columns) {
  columns.forEach((x, i) => {
    const up = (tick + i * 7) % 20;
    for (let k = 0; k < 5; k++) px(x + [0, 1, 1, 0, -1][(k + up) % 5], 34 - up + k * 2, 2, 2, k % 2 ? '#fffaf0' : C.f);
  });
}

// The home page: everyone on the counter.
export function drawCrew(px, { tick }) {
  kitchen(px, tick);
  parade(px, tick, 72);
  extra(px, 'ribeye', 2, 90, tick + 1); extra(px, 'ice', 53, 91, tick + 3); extra(px, 'filet', 70, 90, tick);
  cat(px, 96, 79, tick, false);
  drawFood(px, { food: 'steak', mm: 25, layers: [-18, -10, 20, 50, 70], tick: tick + 5, cx: 86, floor: 74, wide: 22 });
  drawFood(px, { food: 'fish', mm: 30, layers: [20, 30, 45, 60, 80], tick, cx: 38, floor: 76, wide: 24 });
}

// One frame. `since` is the frames since the last tap or change of mood.
export function drawStage(px, { scene, food, mm, layers, mood, tick, since, reading }) {
  SCENES[scene](px, tick);
  const squash = [6, 4, -3, -2, 1][since] ?? 0;
  const asleep = scene === 'rest' && mood === 'idle';
  const dance = scene === 'end' && since > 9 ? Math.floor(tick / 3) % 4 : null; // once the shades land
  const body = drawFood(px, { food, mm, layers, mood, tick, squash, asleep, dance });
  if (asleep) {
    stamp(px, 'cap', body.fx - 6, body.cy - body.ry - 4);
    const z = Math.floor(tick / 2) % 12;
    for (const [dx, dy, n] of [[0, 0, 5], [3, 1, 1], [2, 2, 1], [1, 3, 1], [0, 4, 5]]) px(body.fx + 20 + dx, body.cy - body.ry - z + dy, n, 1, C.w);
  }
  if (mood === 'shock') {
    const drop = Math.max(0, 3 - since) * 8;
    const x = body.x0 - (food === 'steak' ? 27 : 15);
    const top = Math.max(17, body.cy - body.ry - 15) - drop;
    px(x + 7, top + 11, 3, body.cy - top - 11, INK); px(x + 8, top + 11, 1, body.cy - top - 12, C.s);
    px(x, top, 17, 11, INK); px(x + 1, top + 1, 15, 9, C.y); px(x + 1, top + 9, 15, 1, C.g);
    px(x + 2, top + 2, 13, 7, '#1f3b14');
    const digits = String(reading ?? '');
    [...digits].forEach((digit, k) => [...GLYPHS[digit]].forEach((on, i) => {
      if (on === '1') px(x + 15 - (digits.length - k) * 4 + (i % 3), top + 3 + Math.floor(i / 3), 1, 1, '#8cf05a');
    }));
  }
  if (mood === 'cool') stamp(px, 'shades', body.fx - 11, Math.min(body.fy - 5, body.fy - 45 + since * 5));
  OVER[scene]?.(px, tick);
}
