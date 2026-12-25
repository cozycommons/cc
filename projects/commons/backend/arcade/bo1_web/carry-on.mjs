import { gameText } from './controls.mjs';
import { queryDvar } from './zombies-options.mjs';

const KEY = 'cozy-bo1-carry-on';
const MAX_AGE_MS = 7 * 86_400_000;
// The game writes this line at the start of each round of a solo game: version, map, round, points and what the player had.
const LINE = /^v1\|(zombie_[a-z0-9_]{1,25})\|([1-9]\d{0,2})\|(\d{1,9})(\|[\w:,.-]+){11}$/;
const MAX_LINE = 900;

export function readLine(text) {
  const [, map, round, score] = (typeof text === 'string' && text.length <= MAX_LINE && LINE.exec(text)) || [];
  return map ? { line: text, map, round: Number(round), score: Number(score) } : null;
}

export const snapshot = (game) => readLine(queryDvar(game, 'bo1zm_snap'));

// One game a map, for the account that played it.
export function createCarryOn({ storage, account = '', now = () => Date.now() }) {
  const read = () => {
    try {
      return JSON.parse(storage.getItem(KEY)) || {};
    } catch {
      return {};
    }
  };
  const write = (all) => {
    try {
      storage.setItem(KEY, JSON.stringify(all));
    } catch { /* it cannot be kept in this browser */ }
  };
  const drop = (map) => {
    const { [map]: gone, ...rest } = read();
    if (gone) write(rest);
  };
  return {
    drop,
    keep: (map, game) => write({ ...read(), [map]: { ...game, account, at: now() } }),
    find(map) {
      const game = read()[map];
      const line = readLine(game?.line);
      if (!line || line.map !== map || line.round < 2 || game.account !== account || !(now() - game.at < MAX_AGE_MS)) return null;
      return { ...game, ...line };
    },
  };
}

// The console takes a command letter by letter up to 511 of them, and a line can be longer.
export function sendLine(game, line, text = gameText()) {
  if (!game._rex_bo1_cmd || !text) return false;
  game._rex_bo1_cmd(text(`set bo1zm_resume ${line}`));
  return true;
}
