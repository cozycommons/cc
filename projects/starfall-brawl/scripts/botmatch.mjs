// Headless CPU-vs-CPU matches for balance and stability checks.
import { createMatch, stepMatch } from '../src/sim.js';
import { ROSTER } from '../src/fighters.js';
const n = Number(process.argv[2] || 5);
const wins = {}, games = {};
for (let a = 0; a < ROSTER.length; a++) for (let b = 0; b < ROSTER.length; b++) for (let s = 0; s < n; s++) {
  const m = createMatch({ chars: [a, b], stage: s % 3, cpu: [7, 7], seed: 11 + s * 97 + a * 7 + b });
  const koP = [];
  let frames = 0;
  while (!m.over && frames < 60 * 600) {
    const before = m.fighters.map(f => f.percent);
    stepMatch(m); frames++;
    for (const e of m.events) if (e.type === 'ko') koP.push(Math.round(before[e.id]));
    for (const f of m.fighters) if (![f.x, f.y, f.vx, f.vy, f.percent].every(Number.isFinite)) throw new Error('NaN in ' + f.ch.id + ' ' + f.state);
  }
  for (const i of [a, b]) games[ROSTER[i].id] = (games[ROSTER[i].id] || 0) + 1;
  if (m.over && m.over.winner >= 0) { const w = ROSTER[[a, b][m.over.winner]].id; wins[w] = (wins[w] || 0) + 1; }
  if (s === 0) console.log(ROSTER[a].id, 'vs', ROSTER[b].id, m.over ? 'winner ' + m.over.winner : 'TIMEOUT', (frames / 60).toFixed(0) + 's', 'KO%', koP.join(','),
    'sd', m.fighters.map(f => f.stats.sds).join('/'));
}
console.log(Object.fromEntries(Object.keys(games).map(k => [k, ((wins[k] || 0) / games[k]).toFixed(2)])));
