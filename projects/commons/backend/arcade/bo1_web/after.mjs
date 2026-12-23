import { matchReport } from './progress.mjs';

const TITLES = { won: 'Victory', lost: 'Defeat', tied: 'Draw' };
const plus = (n) => `+${n.toLocaleString('en-US')}`;

export function afterLines(report) {
  if (!report) return { title: 'Match over', rows: [], rank: null, unlocks: '' };
  const { result, kills, deaths, xp, points, streak, weapon, before, after, unlocks } = report;
  return {
    title: TITLES[result] || 'Match over',
    rows: [
      ['Kills / deaths', `${kills} / ${deaths}`],
      streak > 1 && ['Best streak', String(streak)],
      weapon && ['Best weapon', `${weapon.label} · ${weapon.kills} ${weapon.kills === 1 ? 'kill' : 'kills'}`],
      ['Match XP', plus(xp)],
      points > 0 && ['Points earned', plus(points)],
    ].filter(Boolean),
    rank: {
      level: after.level,
      title: after.level > before.level ? `Level up: ${before.level} to ${after.level}` : `Level ${after.level}`,
      left: after.left,
      fraction: after.fraction,
    },
    unlocks: unlocks.length ? `Unlocked ${unlocks.join(', ')}` : '',
  };
}

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

export function createAfterPanel(root, { onLobby }) {
  let skip = false;
  let timer = 0;
  let focused = null;
  const report = element('div', 'after-box');
  const count = element('p', 'after-count');
  const play = element('button', 'after-play', 'Play now');
  const lobby = element('button', '', 'Change map or class');
  play.type = 'button';
  lobby.type = 'button';
  play.addEventListener('click', () => { skip = true; play.disabled = true; play.textContent = 'Starting…'; });
  lobby.addEventListener('click', () => { lobby.disabled = true; onLobby(); });
  const nextTitle = element('p', 'after-dim');
  const next = element('div', 'after-box after-next', nextTitle, count, play, lobby);
  root.replaceChildren(report, next);
  // The game listens for keys on the page, so keys pressed on these buttons must stop here.
  for (const type of ['keydown', 'keyup']) root.addEventListener(type, (event) => event.stopPropagation());

  return {
    skipped: () => skip,
    show(before, after) {
      const { title, rows, rank, unlocks } = afterLines(before && after ? matchReport(before, after) : null);
      const list = element('dl', '');
      for (const [label, value] of rows) list.append(element('div', '', element('dt', '', label), element('dd', '', value)));
      report.replaceChildren(element('h2', '', title), list);
      if (!rank) return;
      const bar = element('progress', '');
      bar.max = 1;
      bar.value = rank.fraction;
      bar.setAttribute('aria-label', 'Progress to the next level');
      const left = rank.left ? `${rank.left.toLocaleString('en-US')} XP to level ${rank.level + 1}` : 'Top level';
      report.append(element('div', 'after-rank',
        element('strong', '', String(rank.level)),
        element('div', '', element('b', '', rank.title), bar, element('span', '', unlocks || left))));
    },
    open(seconds) {
      skip = false;
      play.disabled = false;
      play.textContent = 'Play now';
      play.hidden = seconds === null;
      nextTitle.textContent = seconds === null ? 'Next match' : 'Next match in';
      let left = seconds;
      const tick = () => { count.textContent = seconds === null ? 'Waiting for the host' : `0:${String(Math.max(0, left)).padStart(2, '0')}`; left -= 1; };
      tick();
      clearInterval(timer);
      timer = setInterval(tick, 1000);
      root.hidden = false;
      if (document.pointerLockElement) document.exitPointerLock();
      focused = document.activeElement;
      (play.hidden ? lobby : play).focus();
    },
    close() {
      skip = false;
      clearInterval(timer);
      if (root.hidden) return;
      root.hidden = true;
      focused?.focus?.();
    },
  };
}
