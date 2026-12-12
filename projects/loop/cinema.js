import { preloadStory, story } from './story.js';
import { duration, shotMs } from './taste.js';

const art = new Map();
function image(name) {
  if (!art.has(name)) {
    const img = new Image();
    img.src = '/art/' + name + '.webp';
    art.set(name, img);
  }
  return art.get(name);
}

export function preload(film) {
  if (film.world) return preloadStory(film);
  for (const [, set, hero, prop] of film.shots) {
    image(set);
    image(hero);
    image(prop);
  }
}

const { PI, sin, cos, abs } = Math;
const tau = 2 * PI;
const fraction = x => x - Math.floor(x);

function stamp(ctx, sprite, x, y, size, rotation = 0, stretch = 1) {
  if (!sprite.naturalWidth) return;
  const scale = size / Math.max(sprite.naturalWidth, sprite.naturalHeight);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.scale(scale / stretch, scale * stretch);
  ctx.drawImage(sprite, -sprite.naturalWidth / 2, -sprite.naturalHeight / 2);
  ctx.restore();
}

function choreograph(ctx, hero, prop, move, p) {
  const beat = p * tau;
  const wave = sin(beat);
  const hop = abs(sin(beat * 2));
  const squash = .93 + hop * .12;
  const tilt = sin(beat * 2) * .1;
  const star = (x, y, size = 330, r = tilt, sy = squash) => stamp(ctx, hero, x, y, size, r, sy);
  const item = (...args) => stamp(ctx, prop, ...args);

  switch (move) {
    case 'swarm':
      for (let i = 0; i < 19; i++) {
        const x = (i * 191) % 620 - 310;
        const y = fraction(i * .237 + p * (1 + i % 3 * .3)) * 1100 - 530;
        item(x + wave * 38, y, 75 + i % 4 * 25, beat * (i % 2 ? .5 : -.5));
      }
      star(-16 + wave * 15, 10 - hop * 14, 334 + p * 40);
      item(-176, 165 - 35 * wave, 179, -.32 + tilt);
      break;
    case 'bounce':
      item(-285 + 570 * p, 156, 132, beat * 2);
      star(42 * wave, 44 - 128 * abs(wave), 324, wave * .22, .87 + .22 * abs(wave));
      break;
    case 'orbit':
      for (let i = 0; i < 6; i++) {
        const a = beat + i * tau / 6;
        if (sin(a) < 0) item(207 * cos(a), 76 + sin(a) * 106, 75, a);
      }
      star(0, -28 + 14 * wave, 328, tilt);
      for (let i = 0; i < 6; i++) {
        const a = beat + i * tau / 6;
        if (sin(a) >= 0) item(207 * cos(a), 76 + sin(a) * 106, 90 + sin(a) * 60, -tilt * 3);
      }
      break;
    case 'race':
      item(-204 + 77 * p, -60 - hop * 40, 245 + 35 * p, .25 - tilt);
      star(55 + wave * 50, 49 - abs(sin(beat * 4)) * 46, 290, .18 + tilt);
      break;
    case 'crush': {
      const hit = Math.min(1, p * 2.2) ** 3;
      const height = 1 - hit * .61 + .05 * hop;
      star(0, 168 - height * 156, 300 * Math.sqrt(height), tilt, Math.sqrt(height));
      item(-15, -378 + 303 * hit - 8 * hop, 361, (1 - hit) * 1.2);
      break;
    }
    case 'spiral':
      for (let i = 0; i < 12; i++) {
        const a = i * 2.4 + beat;
        const radius = 72 + i * 20;
        item(radius * cos(a), radius * sin(a), 110, a);
      }
      star(-12, 6, 172 + p * 296, tau * (1 - p) ** 4, 1);
      break;
    case 'float':
      star(-63 + 35 * wave, -36 + cos(beat) * 52, 294, -.18 + wave * .24, 1);
      item(119 - wave * 65, 115 + 50 * wave, 192, .36 - wave * .6);
      break;
    case 'drop':
      for (let i = 0; i < 9; i++) {
        item(i % 2 ? 185 : -195, fraction(i * .34 - p * 1.7) * 1200 - 600, 138, beat);
      }
      star(wave * 64, -127 + p * 290, 329, -.23 + .52 * wave, 1.04);
      break;
    case 'launch':
      item(-21 + 60 * wave, 273 - p * 278, 198, tilt);
      star(-18 + 60 * wave, 71 - p * 238, 292, tilt, 1 + .08 * hop);
      break;
  }
}

function caption(ctx, line, p, height) {
  const words = line.toUpperCase().split(/\s+/);
  const active = Math.min(words.length - 1, Math.floor(p * words.length));
  const split = line.length > 13 && words.length > 1 ? Math.ceil(words.length / 2) : words.length;
  const rows = [words.slice(0, split), words.slice(split)].filter(row => row.length);
  ctx.save();
  ctx.translate(265, height * .20);
  ctx.rotate(-.04);
  ctx.lineJoin = 'round';
  ctx.font = '64px Anton, sans-serif';
  ctx.textBaseline = 'middle';
  const size = Math.min(1, 443 / Math.max(...rows.map(row => ctx.measureText(row.join(' ')).width)));
  ctx.scale(size, size);
  let index = 0;
  rows.forEach((row, j) => {
    let x = -ctx.measureText(row.join(' ')).width / 2;
    const y = (j - (rows.length - 1) / 2) * 73;
    for (const word of row) {
      const width = ctx.measureText(word).width;
      const emphatic = index === active;
      const bump = emphatic ? 1 + .11 * (1 - fraction(p * words.length)) ** 4 : 1;
      ctx.save();
      ctx.translate(x + width / 2, y);
      ctx.scale(bump, bump);
      ctx.lineWidth = 13;
      ctx.strokeStyle = '#101017';
      ctx.strokeText(word, -width / 2, 5);
      ctx.strokeText(word, -width / 2, 0);
      ctx.fillStyle = emphatic ? '#e2ff43' : '#fff';
      ctx.fillText(word, -width / 2, 0);
      ctx.restore();
      x += width + ctx.measureText(' ').width;
      index++;
    }
  });
  ctx.restore();
}

export function draw(canvas, film, elapsed) {
  const ctx = canvas.getContext('2d', { alpha: false });
  if (film.world) {
    const t = elapsed / shotMs(film) % film.shots.length;
    const i = Math.floor(t);
    const height = canvas.height * 540 / canvas.width;
    ctx.setTransform(canvas.width / 540, 0, 0, canvas.width / 540, 0, 0);
    if (!story(ctx,film,i,fraction(t),height)) return false;
    caption(ctx,film.shots[i][0],fraction(t),height);
    return true;
  }
  const time = (elapsed % duration) / duration * 4;
  const scene = Math.floor(time);
  const p = fraction(time);
  const [words, set, lead, object, motion] = film.shots[scene];
  const [bg, hero, prop] = [set, lead, object].map(image);
  if (!bg.naturalWidth || !hero.naturalWidth || !prop.naturalWidth) return false;
  const height = canvas.height * 540 / canvas.width;
  ctx.setTransform(canvas.width / 540, 0, 0, canvas.width / 540, 0, 0);
  ctx.save();
  ctx.translate(270, height / 2);
  const zoom = Math.max(540 / bg.width, height / bg.height) * (1.15 + .12 * p);
  const dx = motion === 'race' ? 59 - 118 * p : 18 * sin(p * tau);
  const dy = motion === 'launch' ? 134 * p - 63 : motion === 'drop' ? 63 - p * 134 : 0;
  ctx.drawImage(bg, dx - bg.width * zoom / 2, dy - bg.height * zoom / 2, bg.width * zoom, bg.height * zoom);
  const scale = Math.min(1.06, height / 955);
  ctx.scale(scale, scale);
  const impact = motion === 'crush' ? Math.max(0, 1 - Math.abs(p - .46) * 11) : 0;
  ctx.translate(impact * 17 * sin(p * 140), impact * 12 * cos(p * 172));
  const flash = Math.exp(-14 * p);
  const rays = ['launch', 'race', 'drop', 'spiral'].includes(motion);
  ctx.fillStyle = 'rgba(255,255,255,' + (.10 + flash * .38) + ')';
  for (let i = 0; i < 36; i++) {
    const angle = i * tau / 36 + .12 * sin(i);
    const r = 155 + fraction(i * .35 + p * 3) * 290;
    ctx.save();
    ctx.rotate(angle);
    if (rays) {
      ctx.beginPath();
      ctx.moveTo(r, 0);
      ctx.lineTo(r + 190, 8);
      ctx.lineTo(r + 190, -8);
      ctx.fill();
    } else {
      ctx.fillRect(r * .78, 0, 7, 7);
    }
    ctx.restore();
  }
  const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 167);
  shadow.addColorStop(0, '#120d1980');
  shadow.addColorStop(1, '#17132b00');
  ctx.save();
  ctx.translate(-9, 181);
  ctx.scale(1, .18);
  ctx.fillStyle = shadow;
  ctx.fillRect(-175, -175, 350, 350);
  ctx.restore();
  const punch = 1 + .11 * flash;
  ctx.scale(punch, punch);
  choreograph(ctx, hero, prop, motion, p);
  ctx.restore();
  caption(ctx, words, p, height);
  return true;
}
