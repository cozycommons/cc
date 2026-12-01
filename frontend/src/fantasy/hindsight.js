// Synthetic season. No private snapshots, manager identities, or transaction history.
const weeks = [
  [['Glass Cleaners', 1140, 'Orbit', 1035], ['Backboard Club', 1105, 'Late Tip', 1120]],
  [['Glass Cleaners', 1180, 'Backboard Club', 1188], ['Orbit', 1040, 'Late Tip', 995]],
  [['Glass Cleaners', 1130, 'Late Tip', 1160], ['Orbit', 1010, 'Backboard Club', 1200]],
  [['Glass Cleaners', 1160, 'Orbit', 1240], ['Backboard Club', 1210, 'Late Tip', 1040]],
  [['Glass Cleaners', 1090, 'Backboard Club', 1148], ['Orbit', 1030, 'Late Tip', 980]],
  [['Glass Cleaners', 1150, 'Late Tip', 940], ['Orbit', 970, 'Backboard Club', 1130]],
];

const mean = numbers => numbers.reduce((sum, n) => sum + n, 0) / numbers.length;

export function scheduleLuck(completedWeeks) {
  if (completedWeeks.length < 2) return [];
  const byTeam = new Map();
  completedWeeks.forEach((week, i) => {
    const average = mean(week.flatMap(([, home, , away]) => [home, away]));
    for (const [home, pf, away, pa] of week) {
      for (const [team, own, foe, against] of [[home, pf, away, pa], [away, pa, home, pf]]) {
        if (!byTeam.has(team)) byTeam.set(team, []);
        byTeam.get(team).push({ week: i + 1, foe, own, against, relative: own - average, league: average });
      }
    }
  });
  return [...byTeam].flatMap(([name, entries]) => {
    const rows = entries.flatMap(entry => {
      const others = byTeam.get(entry.foe).filter(row => row.week !== entry.week);
      if (!others.length) return [];
      const strength = mean(others.map(r => r.relative));
      return [{ ...entry, strength, timing: entry.against - entry.league - strength }];
    });
    if (!rows.length) return [];
    return [{
      name, rows, strength: mean(rows.map(r => r.strength)), timing: mean(rows.map(r => r.timing)),
      differential: mean(rows.map(r => r.against - r.league))
    }];
  }).sort((a, b) => a.timing - b.timing || a.name.localeCompare(b.name));
}

const curry = { id: 3975, name: 'Stephen Curry' };
const jokic = { id: 3112335, name: 'Nikola Jokić' };
const tatum = { id: 4065648, name: 'Jayson Tatum' };
const durant = { id: 3202, name: 'Kevin Durant' };
const edwards = { id: 4594268, name: 'Anthony Edwards' };
const booker = { id: 3136193, name: 'Devin Booker' };
const brunson = { id: 3934672, name: 'Jalen Brunson' };
const adebayo = { id: 4066261, name: 'Bam Adebayo' };

const injuryGames = [
  ['Orbit', curry, 7], ['Orbit', durant, 5],
  ['Late Tip', tatum, 6], ['Late Tip', edwards, 3],
  ['Glass Cleaners', booker, 5], ['Glass Cleaners', adebayo, 2],
  ['Backboard Club', brunson, 3], ['Backboard Club', jokic, 1],
];
const moves = [
  { name: 'Glass Cleaners', week: 3, add: adebayo, drop: jokic, settled: true, moved: [18, 17], held: [30, 31, 31] },
  { name: 'Late Tip', week: 4, add: booker, drop: edwards, settled: true, moved: [14, 23], held: [25, 19, 33] },
  { name: 'Orbit', week: 5, add: brunson, drop: curry, settled: true, moved: [15, 33], held: [47, 30] },
  { name: 'Backboard Club', week: 6, add: tatum, drop: durant, settled: false, moved: [], held: [33] },
];

export function injuryTotals(games) {
  const teams = new Map();
  for (const [name, player, missed] of games) {
    if (!teams.has(name)) teams.set(name, []);
    teams.get(name).push({ player, missed });
  }
  return [...teams].map(([name, rows]) => ({ name, rows, missed: rows.reduce((sum, row) => sum + row.missed, 0) }))
    .sort((a, b) => b.missed - a.missed || a.name.localeCompare(b.name));
}

export function moveRegrets(history) {
  const total = rows => rows.reduce((sum, p) => sum + p, 0);
  return history.filter(row => row.settled).map(row => {
    const movedPoints = total(row.moved);
    const heldPoints = total(row.held);
    return { ...row, movedPoints, heldPoints, regret: heldPoints - movedPoints };
  }).filter(row => row.regret > 0).sort((a, b) => b.regret - a.regret || a.week - b.week);
}

export const demo = {
  luck: scheduleLuck(weeks),
  injuries: injuryTotals(injuryGames),
  regrets: moveRegrets(moves),
  weekCount: weeks.length,
};
