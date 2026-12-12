// CPU opponent. Produces the same input struct a human controller does.
const { abs, sign, hypot } = Math;
const N = { x: 0, y: 0, cx: 0, cy: 0 };
const frames = (n, inp) => Array.from({ length: n }, () => inp);

export function cpuInput(m, f) {
  const ai = f.ai, lvl = f.cpu, r = m.rng;
  if (ai.q.length) return { ...N, ...ai.q.shift() };
  const foe = m.fighters.find(o => o !== f);
  const main = m.stage.plats[0];
  const out = { ...N };
  const act = (...steps) => { ai.q.push(...steps.flat(), {}); return { ...N, ...ai.q.shift() }; };
  if (!foe) return out;

  if (f.state === 'ledge') {
    if (f.t < 14 + (9 - lvl) * 3) return out;
    const k = r();
    const toward = -f.ledge.side;
    return act(k < .35 ? { x: toward } : k < .6 ? { jump: true, x: toward } : k < .8 ? { attack: true } : { shield: true });
  }
  if (f.state === 'grabbing') {
    if (f.t < 12) return out;
    if (f.t < 30 && r() < .5) return act({ attack: true });
    const k = r(), edge = f.x * f.face > main.r - 4;
    return act(edge || k < .35 ? { x: f.face } : k < .55 ? { x: -f.face } : k < .8 ? { y: 1 } : { y: -1 });
  }
  if (f.state === 'grabbed') return m.frame % 6 < 3 ? { ...N, attack: true } : out;
  if (f.state === 'respawn') return f.t > 60 ? { ...N, x: sign(foe.x - f.x) || 1 } : out;
  if (f.state === 'hitstun') return { ...N, x: -sign(f.x) || 0, y: f.y > 6 ? -1 : 0, shield: f.tumble && f.y < 1.2 && f.ky + f.vy < 0 && m.frame % 9 === 0 && r() < lvl / 12 };

  const off = !f.ground && (f.x < main.l || f.x > main.r || f.y < main.y - .2);
  if (off) {
    const toStage = sign(-f.x) || 1;
    out.x = abs(f.x) > main.r - .4 ? toStage : 0;
    const falling = f.vy + f.ky < -.02;
    const below = f.y + f.ch.h < main.y - .3;
    if (f.state === 'air' && falling) {
      if (f.jumpsLeft > 0 && (below || f.y < 1.5)) return act({ jump: true, x: toStage });
      if (!f.usedUp && (below || abs(f.x) > main.r + 5 || f.y < -1)) return act({ special: true, y: 1, x: toStage * .7 });
      if (!f.airdodged && below && f.usedUp) return act({ shield: true, x: toStage * .6, y: .8 });
    }
    return out;
  }

  const dx = foe.x - f.x, dy = foe.y - f.y, dist = hypot(dx, dy), toward = sign(dx) || f.face;
  const range = f.ch.ai.range * f.ch.size + .3;
  const foeOff = foe.state !== 'respawn' && (foe.x < main.l - .3 || foe.x > main.r + .3) && !foe.ground;
  const foeGone = foe.state === 'dead' || foe.state === 'out' || foe.state === 'respawn' || foe.invuln > 20;

  if (ai.wait > 0) ai.wait--;
  const ready = ai.wait === 0;
  const think = () => { ai.wait = Math.floor((10 - lvl) * 2.2 + r() * 10); };

  if (f.state === 'shield') {
    if (ai.shield > 0) {
      ai.shield--;
      if (dist < 1.6 && foe.state !== 'attack' && r() < .08 * lvl) return act({ shield: true, attack: true });
      return { ...N, shield: true };
    }
    return out;
  }

  // Defend against a telegraphed attack.
  if (f.ground && ready && foe.state === 'attack' && dist < 3.2 && foe.t < (foe.move.hits[0]?.s ?? 0) + 2 && r() < .09 * lvl) {
    think();
    const k = r();
    if (k < .6) { ai.shield = 10 + Math.floor(r() * 14); return { ...N, shield: true }; }
    if (k < .8) return act(frames(2, { shield: true }), { shield: true, y: -1 });
    return act(frames(2, { shield: true }), { shield: true, x: -toward });
  }
  if (!f.ground && f.state === 'air' && ready && foe.state === 'attack' && dist < 2.4 && !f.airdodged && r() < .04 * lvl) {
    think(); return act({ shield: true, x: -toward });
  }

  if (foeGone) {
    out.x = abs(f.x) > 2 ? sign(-f.x) * .6 : 0;
    return out;
  }

  // Stay on stage; guard the edge when the foe is off it.
  if (foeOff) {
    const edge = sign(foe.x) * (main.r - 1.2);
    const gx = edge - f.x;
    out.x = abs(gx) > .4 ? sign(gx) : 0;
    if (f.ground && abs(gx) < 1 && ready) {
      if (f.face !== sign(foe.x)) out.x = sign(foe.x) * .3;
      if (dist < range + 1 && foe.y > -1.5) { think(); return act(r() < .5 ? { x: sign(foe.x), attack: true, smash: true } : { y: -1, attack: true }); }
      if (f.ch.ai.proj && abs(dy) < 1.2 && r() < .05) { think(); return act({ special: true }); }
      if (dist < 5 && foe.y > 0 && r() < .02 * lvl) { think(); return act(frames(4, { jump: true, x: sign(foe.x) }), frames(8, { x: sign(foe.x) }), { x: sign(foe.x), attack: true }, frames(14, { x: -sign(foe.x) })); }
    }
    return out;
  }

  // Movement toward the foe, with spacing.
  const want = dist > range * .8 ? toward : 0;
  out.x = want * (dist > 4 ? 1 : .75);
  if (f.ground) {
    const g = f.ground;
    if (out.x && (f.x + out.x * 1.2 < main.l + .3 || f.x + out.x * 1.2 > main.r - .3) && g.solid) out.x = 0;
    if (!g.solid && dy < -1.5 && abs(dx) < 4 && r() < .08) return act(frames(2, { y: -1 }));
    if (dy > 1.8 && abs(dx) < 5 && r() < .07) return act(frames(dy > 3.2 ? 8 : 3, { jump: true, x: toward * .6 }));
  } else if (f.state === 'air') {
    if (dy > 1.5 && f.jumpsLeft > 0 && f.vy < 0 && abs(dx) < 4 && r() < .06) return act({ jump: true, x: toward });
    if (dy < -2 && f.vy < 0 && abs(dx) < 1.5) out.y = -1;
  }

  if (!ready || (f.state !== 'stand' && f.state !== 'air')) return out;
  const vulnerable = foe.state === 'dizzy' || foe.state === 'down' || foe.state === 'land' || foe.state === 'helpless' || (foe.state === 'attack' && foe.t > 12);
  const killy = foe.percent > 85;
  const k = r();

  if (f.ground) {
    if (dist < range && abs(dy) < 1.4) {
      think();
      f.face = toward;
      if (foe.state === 'shield' && k < .2 + lvl * .06) return act({ grab: true });
      if (foe.state === 'dizzy') return act(frames(40, { x: toward, attack: true, smash: true }));
      if ((vulnerable || killy) && k < .22 + lvl * .03) return act(frames(vulnerable ? 8 : 1, { x: toward, attack: true, smash: true }));
      if (k < .28) return act({ attack: true }, {}, {}, {}, {}, {}, {}, {}, { attack: true });
      if (k < .46) return act({ x: toward * .6, attack: true });
      if (k < .6) return act({ y: -1, attack: true });
      if (k < .72) return act({ grab: true });
      if (k < .8) return act({ x: toward, special: true });
      if (k < .88) return act({ y: -1, attack: true, smash: true });
      if (k < .94 && f.ch.id === 'astra') return act({ y: -1, special: true });
      return act(frames(3, { jump: false }), { jump: true }, {}, {}, {}, {}, { x: toward, attack: true });
    }
    if (abs(dx) < 1.6 && dy > 1 && dy < 4) {
      think();
      if (k < .4) return act({ y: 1, attack: true });
      if (k < .65) return act({ y: 1, attack: true, smash: true });
      if (k < .85) return act(frames(5, { jump: true }), { y: 1, attack: true });
      return act({ y: 1, special: true });
    }
    if (dist > 5 && abs(dy) < 1.5 && f.ch.ai.proj && k < .12) { think(); f.face = toward; return act({ special: true }); }
    if (dist > 3 && dist < 7 && abs(dy) < 1.5 && k < .03) { think(); return act({ x: toward, special: true }); }
    if (dist > 2.5 && dist < 6 && abs(dy) < 2.5 && k < .05 + .01 * lvl) {
      think();
      return act(frames(2, { jump: true, x: toward }), frames(6, { x: toward }), { x: toward, attack: true }, frames(8, { x: toward * .5 }));
    }
  } else if (dist < range + .4) {
    think();
    const above = dy > 1, below = dy < -1.2, front = toward === f.face;
    if (above) return act({ y: 1, attack: true });
    if (below) return act({ y: -1, attack: true });
    if (k < .3) return act({ attack: true });
    return act({ x: front ? f.face : -f.face, attack: true });
  }
  return out;
}
