import { matchReport } from './progress.mjs';
import { matchLook, medalRow } from './after-look.mjs';
import { modeName, scoreboard } from './board.mjs';

const TITLES = { won: 'Victory', lost: 'Defeat', tied: 'Draw' };
const number = (n) => n.toLocaleString('en-US');
const plus = (n) => `+${number(n)}`;
const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${number(n)} times`);

function nemesisLine({ name, killedYou, kills }) {
  if (!kills) return `${name} · killed you ${times(killedYou)}`;
  if (!killedYou) return `${name} · you killed them ${times(kills)}`;
  return `${name} · got you ${killedYou}, you got them ${kills}`;
}

// What the panel says about a match. `seats` is the last scoreboard seen, `report` comes from the player's save.
export function afterMatch(report, seats, gametype = '') {
  const board = seats ? scoreboard(seats, gametype) : null;
  const mine = seats?.find((seat) => seat.me);
  const { result = null, kills = mine?.kills, deaths = mine?.deaths, score = mine?.score, streak = 0, headshots = 0 } = report || {};
  const shown = result || !mine ? { kills, deaths, score } : mine;
  const { xp = 0, bonus = 0, points = 0, nemesis = null, weapon = null, medals = [], unlocks = [], before, after } = report || {};
  const view = {
    title: TITLES[result] || 'Match over',
    news: [board?.news, modeName(gametype)].filter(Boolean).join(' · '),
    highlights: [
      typeof shown.score === 'number' && { label: 'Score', value: number(shown.score) },
      typeof shown.kills === 'number' && { label: 'Kills / deaths', value: `${number(shown.kills)} / ${number(shown.deaths)}` },
      result && { label: 'Best streak', value: number(streak) },
      result && { label: 'Headshots', value: number(headshots) },
    ].filter(Boolean),
    medals,
    rows: [
      nemesis && ['Nemesis', nemesisLine(nemesis)],
      weapon && ['Top weapon', `${weapon.label} · ${number(weapon.kills)} ${weapon.kills === 1 ? 'kill' : 'kills'}`],
      xp > 0 && ['Match XP', bonus > 0 ? `${plus(xp)} · ${number(bonus)} match bonus` : plus(xp)],
      points > 0 && ['CoD Points', plus(points)],
    ].filter(Boolean),
    board,
  };
  if (after) {
    view.rank = {
      level: after.level, level_before: before.level, left: after.left, fraction: after.fraction,
      ...(unlocks.length && { note: `Unlocked ${unlocks.join(', ')}` }),
    };
  }
  return view;
}

export function createAfterPanel({ createPanel, gametype, signedIn, onLobby }) {
  let skip = false;
  const look = matchLook();
  const panel = createPanel({ ...look, signedIn, againLabel: 'Play now', lobbyLabel: 'Change map or class', onAgain: () => { skip = true; }, onLobby });
  return {
    skipped: () => skip,
    show(before, after, { seats = null, saved = false } = {}) {
      const report = before && after ? matchReport(before, after) : null;
      const { medals, ...view } = afterMatch(report, seats, gametype);
      const result = report?.result === 'tied' ? 'draw' : report?.result || '';
      panel.show({ result }, { ...view, saved, feature: medals.length ? medalRow(medals) : null });
    },
    open(seconds) {
      skip = false;
      panel.open(seconds === null ? { waitingFor: 'Waiting for the host' } : { seconds });
    },
    close() {
      skip = false;
      panel.close();
    },
  };
}
