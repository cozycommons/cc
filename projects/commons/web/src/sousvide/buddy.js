// The steak's life as a little guy in the pixel kitchen: it evolves as the plan's center warms up,
// answers when poked, and so do the cat and the circulator. Only jokes live here. Anything a cook
// should act on is in the plan beside the picture.
export const CUT_NAMES = {
  'ribeye-bone': 'Bonelloni Ribeyoni', ribeye: 'Ribeyero Ribeyala', strip: 'Stripalino Drippino',
  filet: 'Filetto Smolini', roast: 'Chonkolino Tenderlino',
};
// The first form goes by its cut's name.
export const FORMS = [
  { line: 'it’s giving fridge' },
  { name: 'Splashini Steakini', line: 'bath arc. do not disturb' },
  { name: 'Almostino Himmerino', line: 'lowkey almost him' },
  { name: 'Sizzlero Sizzlala', line: 'TSSSSS. locked in' },
  { name: 'Don Bisteccone', line: 'FINAL FORM' },
];
const BOOPS = {
  steak: ['bro??', 'occupied', 'that’s crazy', 'personal space??', 'let me cook', 'SIX SEVENNN', 'stop that', 'i’m telling the cat'],
  cat: ['i’m off the clock', 'zzz. what', 'is it steak yet', 'not my job', 'this is workplace boopage', 'ok one more pat'],
  stick: ['blub', 'blub blub', 'i spin. that’s it', 'this is my whole personality', 'BLUB'],
};
export const boopLine = (what, n) => BOOPS[what][(n - 1) % BOOPS[what].length];

// What is at a point of the 200 x 112 picture.
export function whatIsAt(x, y, form) {
  if (x >= 118 && x <= 156 && y >= 76) return 'cat';
  return form < 3 && x >= 67 && x <= 86 && y < 78 ? 'stick' : 'steak';
}

const K = {
  ink: '#2d2422', white: '#fffaf0', shoe: '#3fa1e0', gold: '#ffc531', goldDark: '#c98a11', red: '#d43d3d', ice: '#bfe6f5',
  glass: '#8fd0f0', mouth: '#5c1a1a', lid: '#7d2434', duck: '#ffd34d', beak: '#f2662a',
};

// Where the steak stands in each form, in place of the plain one.
export function bodyAt({ form, squash }, tick) {
  const shiver = form === 0 ? Math.floor(tick / 90) % 2 : 0;
  const hop = form === 3 ? Math.round(Math.abs(Math.sin(tick / 170)) * 4) : 0;
  const bob = form < 3 ? Math.round(Math.sin(tick / 300)) : 0;
  const s = squash ? 3 : 0;
  const y = form < 3 ? 49 : form === 3 ? 41 : 48;
  return { x: 22 + shiver - s, y: y + bob - hop + s, w: 40 + 2 * s, h: 17 - s };
}

// Arms, legs and sneakers go behind the steak.
export function drawLimbs(px, { form }, { x, y, w, h }, tick) {
  const kick = Math.floor(tick / (form === 3 ? 170 : 260)) % 2;
  const foot = y + h;
  [[x + 9, kick], [x + w - 13, 1 - kick]].forEach(([lx, up]) => {
    const long = form === 4 ? 3 : 4 - up;
    px(lx, foot - 1, 2, long, K.ink);
    px(lx - 1, foot + long - 2, 6, 2, K.shoe);
    px(lx - 1, foot + long, 7, 1, K.white);
  });
  const raised = form === 2 || form === 3;
  [[x - 3, kick], [x + w + 1, 1 - kick]].forEach(([ax, up], i) => {
    const top = raised ? y - 2 - up * 2 : y + 8 - (form === 1 ? up * 3 : 0);
    px(ax, Math.min(top, y + 8), 2, Math.abs(y + 8 - top) + 2, K.ink);
    px(ax - (i ? 0 : 1), top - 2, 3, 3, K.white);
  });
}

export function drawFace(px, { form, squash, flash }, { x, y, w, h }, tick) {
  const cx = x + Math.round(w / 2);
  const ey = y + 4;
  const blink = tick % 2600 < 130;
  const eye = (ex) => {
    px(ex - 1, ey - 1, 6, 7, K.ink);
    px(ex, ey, 4, 5, K.white);
    px(ex + 1 + (Math.floor(tick / 1100) % 2), ey + 1, 2, 3, K.ink);
  };
  if (squash) { // > <
    [[cx - 10, 1], [cx + 6, -1]].forEach(([ex, d]) => [0, 1, 2, 1, 0].forEach((step, i) => px(ex + (d > 0 ? step : 2 - step), ey + i, 2, 1, K.ink)));
    px(cx - 2, ey + 7, 4, 3, K.mouth);
  } else if (form >= 3) {
    // Shades. It knows.
    px(cx - 13, ey, 26, 2, K.ink);
    px(cx - 11, ey, 9, 6, K.ink); px(cx + 2, ey, 9, 6, K.ink);
    px(cx - 9, ey + 1, 2, 2, K.white); px(cx + 4, ey + 1, 2, 2, K.white);
    px(cx - 4, ey + 8, 9, 3, K.mouth); px(cx - 3, ey + 8, 7, 1, K.white);
    if (form === 4) px(cx + 1, ey + 8, 2, 1, K.gold);
  } else {
    eye(cx - 9); eye(cx + 5);
    if (blink || form === 0) { px(cx - 9, ey, 4, blink ? 5 : 2, K.lid); px(cx + 5, ey, 4, blink ? 5 : 2, K.lid); }
    if (form === 0) {
      [0, 1, 0, 1, 0, 1].forEach((d, i) => px(cx - 3 + i, ey + 8 + d, 1, 1, K.ink)); // teeth chattering
      px(x + 3, y + 2, 3, 1, K.ice); px(x + 4, y + 1, 1, 3, K.ice); px(x + w - 6, y + h - 5, 3, 1, K.ice); px(x + w - 5, y + h - 6, 1, 3, K.ice);
    } else if (form === 1) {
      // Swim goggles, pushed up.
      px(x + 2, y, w - 4, 1, K.ink); px(cx - 9, y - 2, 7, 4, K.ink); px(cx + 3, y - 2, 7, 4, K.ink);
      px(cx - 8, y - 1, 5, 2, K.glass); px(cx + 4, y - 1, 5, 2, K.glass);
      px(cx - 2, ey + 7, 5, 2, K.mouth); px(cx - 1, ey + 9, 3, 1, K.mouth);
    } else {
      // Headband, brows, game face.
      px(x, y + 1, w, 2, K.red); px(x - 3, y + 1, 3, 1, K.red); px(x - 4, y + 2, 3, 1, K.red);
      px(cx - 10, ey - 1, 4, 1, K.ink); px(cx - 7, ey, 3, 1, K.ink); px(cx + 7, ey - 1, 4, 1, K.ink); px(cx + 5, ey, 3, 1, K.ink);
      px(cx - 3, ey + 8, 7, 1, K.ink); px(cx + 4, ey + 7, 1, 1, K.ink);
    }
  }
  if (form === 4) { // crown
    px(cx - 7, y - 3, 14, 4, K.gold); px(cx - 7, y, 14, 1, K.goldDark);
    [-7, -1, 5].forEach((d) => px(cx + d, y - 6, 2, 3, K.gold));
    px(cx - 1, y - 2, 2, 1, K.red);
  }
  if (flash > 0) { // evolving: one white blink, and sparks flying out
    if (flash > 0.5) px(x + 1, y + 1, w - 2, h - 2, K.white);
    const far = 6 + (1 - flash) * 16;
    for (let i = 0; i < 10; i += 1) {
      const a = (i / 10) * Math.PI * 2;
      px(cx + Math.cos(a) * (far + w / 2 - 4), y + h / 2 + Math.sin(a) * far, 2, 2, i % 2 ? K.gold : K.white);
    }
  }
}

// Gold sparks around the final form.
export function drawAura(px, { x, y, w, h }, tick) {
  for (let i = 0; i < 14; i += 1) {
    const a = (i / 14) * Math.PI * 2 + tick / 1600;
    const r = 1 + 0.16 * Math.sin(tick / 260 + i * 2);
    px(x + w / 2 + Math.cos(a) * (w / 2 + 8) * r, y + h / 2 - 1 + Math.sin(a) * (h / 2 + 8) * r, 2, 2, i % 2 ? K.gold : K.goldDark);
  }
}

// A rubber duck on the bath, and a face on the circulator.
export function drawBathPals(px, { stick }, tick) {
  const y = 39 + Math.round(Math.sin(tick / 420));
  px(53, y + 2, 9, 4, K.duck); px(58, y - 2, 5, 5, K.duck); px(52, y + 1, 2, 2, K.duck); px(63, y, 2, 2, K.beak); px(60, y - 1, 1, 1, K.ink);
  const look = Math.floor(tick / 900) % 2;
  [71, 77].forEach((ex) => { px(ex, 41, 5, 6, K.white); px(ex + 1 + look, 43, 2, 3, K.ink); });
  px(stick ? 74 : 73, 50, stick ? 5 : 7, stick ? 5 : 1, stick ? K.mouth : K.white);
}
