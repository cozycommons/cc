// The race, drawn with the Chefs characters on their 120 x 92 canvas. `since` is the frames since
// the phase began, or 99 when motion is reduced, so each phase must also make sense as a still.
import { H, W, cat, dither, drawFood, parade, stamp } from '../chefs/pixelFood.js';

const INK = '#2b1d1a';
const LINE = '#fff3e0';
const TRACK = '#c9573f';
const WORN = '#bb4b36';
const SKY = [[0, '#8fc6ea'], [22, '#bfe6f5'], [44, '#ffe3b8']];
const LANES = { steak: { x: 85, floor: 69 }, fish: { x: 34, floor: 88 } };
const COOKED = { fish: [20, 30, 45, 60, 80], steak: [20, 35, 50, 60, 70] };
const BLOCKS = [[0, 20, 20, '#b5654a'], [22, 30, 14, '#9aa3a2'], [40, 12, 32, '#b5654a'], [66, 26, 18, '#dccfb4'], [90, 18, 26, '#8a6f8f'], [118, 28, 16, '#9aa3a2']];
const LOOP = 140;
const wrap = (x, size) => ((x % size) + size) % size;

function park(px, tick, moved) {
  for (let y = 0; y < 46; y += 2) for (let x = 0; x < W; x += 2) px(x, y, 2, 2, dither(SKY, y, x / 2, y / 2));
  for (const [start, y, n] of [[10, 6, 14], [76, 11, 10]]) {
    const x = wrap(start + Math.floor(tick / 8), W + 30) - 20;
    px(x + 3, y, n - 6, 1, '#ffffff'); px(x, y + 1, n, 2, '#ffffff');
  }
  const far = Math.floor(moved / 4);
  for (const [start, top, w, color] of BLOCKS) {
    const x = wrap(start - far + 30, LOOP) - 30;
    px(x, top, w, 46 - top, INK); px(x + 1, top + 1, w - 2, 45 - top, color);
    for (let y = top + 4; y < 42; y += 5) for (let i = 3; i < w - 3; i += 4) px(x + i, y, 2, 2, (i + y) % 3 ? '#ffe38a' : '#6e7b7e');
  }
  for (let i = 0; i < 9; i++) {
    const x = wrap(i * 17 - Math.floor(moved / 2) + 12, 153) - 12;
    px(x + 4, 41, 2, 6, '#694b36'); px(x + 1, 35, 8, 7, '#3a7d1a'); px(x + 2, 33, 6, 8, '#58b72a'); px(x + 3, 35, 2, 1, '#9be06a');
  }
  px(0, 46, W, 6, '#58b72a'); px(0, 46, W, 1, '#7fd24f');
  for (let i = 0; i < 12; i++) px(wrap(i * 11 - moved, 132) - 4, 48 + (i % 3), 2, 1, '#3a7d1a');
}

function track(px, moved) {
  px(0, 52, W, H - 52, TRACK);
  for (let i = 0; i < 46; i++) px(wrap(i * 37 - moved, W + 4) - 2, 54 + ((i * 23) % 37), 2, 1, WORN);
  for (const y of [52, 71, 90]) px(0, y, W, 1, LINE);
}

// Two-pixel checks across both lanes.
function finish(px, x) {
  for (let y = 53; y < 90; y += 2) for (let i = 0; i < 3; i++) px(x + i * 2, y, 2, 2, (i + (y - 53) / 2) % 2 ? INK : '#ffffff');
}

function dust(px, x, floor, tick) {
  for (let i = 0; i < 3; i++) {
    const age = (tick + i * 2) % 6;
    px(x - 18 - age * 3, floor - 1 - age, 4 - Math.floor(age / 2), 3 - Math.floor(age / 3), '#f2d2b4');
  }
}

export function drawRace(px, { phase, tick, since, winner = 'fish' }) {
  const still = since === 99;
  const going = phase === 'go';
  const moved = going ? (still ? 60 : since * 5) : 0;
  park(px, tick, moved);
  if (phase === 'idle') parade(px, tick, 51);
  track(px, moved);

  if (phase === 'done') finish(px, 57);
  else {
    px(LANES.steak.x + 22 - moved, 53, 2, 18, LINE);
    px(LANES.fish.x + 25 - moved, 72, 2, 18, LINE);
  }

  // The cat is the starter, and sleeps until it has to work.
  const awake = ['marks', 'set', 'go'].includes(phase);
  const catX = 42 - moved;
  if (catX > -24) {
    cat(px, catX, 42, tick, awake);
    if (going && since < 6) for (const [dx, dy] of [[16, -9], [21, -3], [11, -14]]) stamp(px, 'star', catX + dx + since, 42 + dy - since);
  }

  for (const food of ['steak', 'fish']) {
    const lane = LANES[food];
    const pose = { food, mm: 4, layers: COOKED[food], tick: tick + (food === 'steak' ? 5 : 0), cx: lane.x, floor: lane.floor, wide: 21 };
    if (phase === 'ready' && !still && since < 24) {
      pose.cx -= (24 - since) * 4;
      pose.stride = tick % 4;
    } else if (phase === 'marks') pose.squash = still ? 7 : Math.min(7, since * 2);
    else if (phase === 'set') Object.assign(pose, { squash: -2, cx: lane.x + 3, tick: 0 });
    else if (going) {
      const lead = Math.round(Math.sin(tick / 9 + (food === 'fish' ? 0 : 3)) * 5);
      Object.assign(pose, { cx: lane.x + lead, stride: (tick + (food === 'fish' ? 0 : 1)) % 4 });
      dust(px, pose.cx, lane.floor, pose.tick);
    } else if (phase === 'done') {
      const won = food === winner;
      pose.cx = won ? 88 : 30;
      if (won) pose.dance = still ? 1 : Math.floor(tick / 3) % 4;
    }
    drawFood(px, pose);
  }

  if (phase === 'done') for (let i = 0; i < 24; i++) {
    px((i * 41) % W, (tick * 2 + i * 23) % (H + 6), 2, (tick + i) % 4 < 2 ? 2 : 1, ['#ffc531', '#58b72a', '#f2662a', '#ff6b9a', '#ffffff'][i % 5]);
  }
}
