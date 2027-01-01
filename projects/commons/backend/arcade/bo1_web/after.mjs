import { matchReport } from './progress.mjs';
import { matchLook, medalRow } from './after-look.mjs';
import { mapName, modeName, scoreboard } from './board.mjs';

const HOST_LEFT = 'The host left or the connection dropped, so this match has no result.';
const TITLES = { won: 'Victory', lost: 'Defeat', tied: 'Draw' };
const number = (n) => n.toLocaleString('en-US');
const plus = (n) => `+${number(n)}`;
const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${number(n)} times`);

function nemesisLine({ name, killedYou, kills }) {
  if (!kills) return `${name} · killed you ${times(killedYou)}`;
  if (!killedYou) return `${name} · you killed them ${times(kills)}`;
  return `${name} · got you ${killedYou}, you got them ${kills}`;
}

// What the panel says about a match. `seen` is the last scoreboard read, `report` comes from the player's save.
export function afterMatch(report, seen, gametype = '', dropped = false) {
  const board = seen ? scoreboard(seen, gametype) : null;
  const mine = seen?.seats.find((seat) => seat.me);
  const { result = null, finished = false, streak = 0, headshots = 0 } = report || {};
  const shown = finished || !mine ? report || {} : mine;
  const { xp = 0, bonus = 0, points = 0, nemesis = null, weapon = null, medals = [], unlocks = [], before, after } = report || {};
  const view = {
    title: TITLES[result] || 'Match over',
    news: [board?.news, modeName(gametype)].filter(Boolean).join(' · '),
    ...(dropped && !finished && { note: HOST_LEFT }),
    highlights: [
      typeof shown.score === 'number' && { label: 'Score', value: number(shown.score) },
      typeof shown.kills === 'number' && { label: 'Kills / deaths', value: `${number(shown.kills)} / ${number(shown.deaths)}` },
      finished && { label: 'Best streak', value: number(streak) },
      finished && { label: 'Headshots', value: number(headshots) },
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

export function nextMatchNote(next) {
  const label = [mapName(next?.map), modeName(next?.gametype)].filter(Boolean).join(' · ');
  return label ? `Next up: ${label}` : '';
}

export function createAfterPanel({ createPanel, signedIn, onLobby }) {
  let skip = false;
  let nextLine = null;
  const look = matchLook();
  const panel = createPanel({ ...look, signedIn, againLabel: 'Play now', lobbyLabel: 'Change map or class', onAgain: () => { skip = true; }, onLobby });
  const ensureNextLine = () => {
    if (nextLine && nextLine.isConnected) return nextLine;
    const box = typeof document !== 'undefined' ? document.querySelector('.cozy-after-next') : null;
    if (!box) return null;
    nextLine = document.createElement('p');
    nextLine.className = 'cozy-after-dim bo1-next-match';
    nextLine.hidden = true;
    box.prepend(nextLine);
    return nextLine;
  };
  return {
    skipped: () => skip,
    nextMatch(next) {
      const node = ensureNextLine();
      if (!node) return;
      const text = nextMatchNote(next);
      node.textContent = text;
      node.hidden = !text;
    },
    show(before, after, { seen = null, saved = false, gametype = '', dropped = false } = {}) {
      const report = before && after ? matchReport(before, after, gametype, dropped) : null;
      const { medals, ...view } = afterMatch(report, seen, gametype, dropped);
      const result = report?.result === 'tied' ? 'draw' : report?.result || '';
      panel.show({ result }, { ...view, saved, feature: medals.length ? medalRow(medals) : null });
    },
    open(seconds) {
      skip = false;
      panel.open(seconds === null ? { waitingFor: 'Waiting for the host' } : { seconds });
    },
    close() {
      skip = false;
      if (nextLine) {
        nextLine.textContent = '';
        nextLine.hidden = true;
      }
      panel.close();
    },
  };
}
