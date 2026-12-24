// The after-match panel shared by game pages: result, numbers, rank, what was saved, then play again.
const TITLES = { won: 'Victory', lost: 'Defeat', draw: 'Draw' };
const EXTRAS = [
  ['round', 'Round reached'], ['assists', 'Assists'], ['headshots', 'Headshots'], ['streak', 'Best streak'],
  ['revives', 'Revives'], ['downs', 'Downs'], ['points', 'Points'], ['captures', 'Captures'], ['xp', 'Match XP'],
];
const STYLE = `
.cozy-after { --after-accent: #f0a04b; --after-on-accent: #15120d; --after-backdrop: rgba(10, 10, 12, 0.92); --after-box: #18181c; --after-text: #f4efe6; --after-dim: #c4beb3; --after-line: rgba(255, 255, 255, 0.18); --after-button: #26262c; --after-radius: 8px; --after-font: system-ui, sans-serif; --after-title-font: var(--after-font); --after-ours: #2f6fb8; --after-theirs: #a83a32; position: fixed; inset: 0; z-index: 2147483000; display: flex; flex-wrap: wrap; gap: 16px; align-content: safe center; justify-content: center; overflow: auto; padding: 24px; background: var(--after-backdrop); color: var(--after-text); font: 15px/1.45 var(--after-font); }
.cozy-after-art { position: fixed; inset: 0; z-index: -1; overflow: hidden; pointer-events: none; }
.cozy-after[hidden], .cozy-after [hidden] { display: none; }
.cozy-after:focus { outline: none; }
.cozy-after :is(h2, p, dl, dd) { margin: 0; }
.cozy-after-box { box-sizing: border-box; display: grid; gap: 14px; align-content: start; flex: 1 1 300px; max-width: 460px; padding: 24px; border: 1px solid var(--after-line); border-radius: var(--after-radius); background: var(--after-box); }
.cozy-after-next { max-width: 320px; text-align: center; }
.cozy-after h2 { font: 700 34px/1.1 var(--after-title-font); }
.cozy-after-news { font-size: 17px; }
.cozy-after-highlights { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
.cozy-after-highlights > div { display: flex; flex-direction: column-reverse; justify-content: flex-end; padding: 10px 12px; border: 1px solid var(--after-line); border-radius: var(--after-radius); }
.cozy-after-highlights dd { font: 700 26px/1.15 var(--after-title-font); text-align: left; }
.cozy-after-highlights .best { border-color: var(--after-accent); }
.cozy-after-highlights .best dd { color: var(--after-accent); }
.cozy-after dl:not(.cozy-after-highlights) { display: grid; gap: 8px; }
.cozy-after dl:not(.cozy-after-highlights) div { display: flex; justify-content: space-between; gap: 16px; padding-bottom: 8px; border-bottom: 1px solid var(--after-line); }
.cozy-after :is(dt, .cozy-after-dim) { color: var(--after-dim); }
.cozy-after dl:not(.cozy-after-highlights) dd { font-weight: 600; text-align: right; }
.cozy-after-rank { display: grid; grid-template-columns: auto 1fr; gap: 14px; align-items: center; }
.cozy-after-rank > strong { display: grid; place-items: center; min-width: 56px; height: 56px; border: 2px solid var(--after-accent); border-radius: var(--after-radius); color: var(--after-accent); font-size: 26px; }
.cozy-after-rank > div { display: grid; gap: 6px; }
.cozy-after progress { width: 100%; accent-color: var(--after-accent); }
.cozy-after a { color: inherit; }
:is(.cozy-after-awards, .cozy-after-board) { flex: 1 1 100%; max-width: 940px; min-width: 0; }
.cozy-after .cozy-after-awards dl { grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 8px 20px; }
.cozy-after-awards .mine :is(dt, dd) { color: var(--after-accent); }
.cozy-after h3 { margin: 0; font-size: 19px; line-height: 1.2; }
.cozy-after-teams { position: relative; display: grid; grid-template-columns: repeat(auto-fit, minmax(270px, 1fr)); gap: 16px; align-items: start; max-height: 45vh; overflow: auto; }
.cozy-after table { --after-side: var(--after-theirs); width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 14px; line-height: 1.25; }
.cozy-after table.cozy-after-ours { --after-side: var(--after-ours); }
.cozy-after caption { padding: 5px 8px; background: var(--after-side); color: #fff; text-align: left; }
.cozy-after caption span { float: right; }
.cozy-after :is(th, td) { width: 48px; padding: 3px 0; text-align: right; }
.cozy-after :is(th, td):first-child { width: auto; padding-left: 8px; text-align: left; }
.cozy-after :is(th, td):last-child { padding-right: 8px; }
.cozy-after th { position: sticky; top: 0; background: var(--after-button); color: var(--after-dim); font-size: 12px; font-weight: 400; }
.cozy-after tr.cozy-after-me { color: var(--after-accent); font-weight: 700; }
.cozy-after td.cozy-after-best { color: var(--after-accent); font-weight: 700; }
.cozy-after-name { display: flex; align-items: center; gap: 6px; }
.cozy-after-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cozy-after-name b { flex: none; padding: 0 5px; background: var(--after-accent); color: var(--after-on-accent); font-size: 11px; }
.cozy-after button { min-height: 44px; padding: 0 18px; border: 1px solid var(--after-line); border-radius: var(--after-radius); background: var(--after-button); color: inherit; font: inherit; cursor: pointer; }
.cozy-after button.cozy-after-play { border-color: transparent; background: var(--after-accent); color: var(--after-on-accent); font-size: 18px; font-weight: 700; }
.cozy-after button:disabled { opacity: 0.6; cursor: default; }
.cozy-after :is(button, a):focus-visible { outline: 3px solid #fff; outline-offset: 2px; }
`;

const number = (value) => value.toLocaleString('en-US');

export function matchRows({ score, kills, deaths, extras = {} }) {
  const known = (value) => typeof value === 'number';
  return [
    known(kills) && known(deaths) && ['Kills / deaths', `${number(kills)} / ${number(deaths)}`],
    known(kills) && !known(deaths) && ['Kills', number(kills)],
    known(score) && ['Score', number(score)],
    ...EXTRAS.map(([key, label]) => known(extras[key]) && [label, number(extras[key])]),
  ].filter(Boolean);
}

// The arcade lives on the domain above the hosts that serve games. Local servers have no such page.
export function profileUrl(host = globalThis.location?.hostname || '') {
  return /^(api|play)\../.test(host) ? `https://${host.replace(/^(api|play)\./, '')}/arcade/profile` : '';
}

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function rankBox(rank) {
  const bar = element('progress', '');
  bar.max = 1;
  bar.value = rank.fraction;
  bar.setAttribute('aria-label', 'Progress to the next level');
  const up = rank.level_before && rank.level > rank.level_before;
  return element('div', 'cozy-after-rank',
    element('strong', '', String(rank.level)),
    element('div', '',
      element('b', '', up ? `Level up: ${rank.level_before} to ${rank.level}` : `Level ${rank.level}`), bar,
      element('span', 'cozy-after-dim', rank.note || (rank.left ? `${number(rank.left)} XP to level ${rank.level + 1}` : 'Top level'))));
}

function savedLine(saved, signedIn) {
  if (saved === false) return null;
  if (!signedIn) return element('p', 'cozy-after-dim', 'Sign in on Cozy Commons to keep your results.');
  if (typeof saved === 'string') return element('p', 'cozy-after-dim', saved);
  if (saved === undefined) return element('p', 'cozy-after-dim', 'Saving…');
  if (saved === null) return element('p', 'cozy-after-dim', 'Not saved yet. It will be sent the next time you play.');
  if (saved.refused) return element('p', 'cozy-after-dim', 'This match could not be saved.');
  const url = profileUrl();
  if (!url) return element('p', 'cozy-after-dim', 'Saved to your profile.');
  const link = element('a', '', 'your profile');
  link.href = url;
  // The game and its room stay open behind the new tab.
  link.target = '_blank';
  link.rel = 'noopener';
  return element('p', 'cozy-after-dim', 'Saved to ', link, '.');
}

function boardRow({ name, tag, me, cells }) {
  const who = element('span', '', name);
  who.title = name;
  return element('tr', me ? 'cozy-after-me' : '',
    element('td', '', element('div', 'cozy-after-name', who, ...(tag ? [element('b', '', tag)] : []))),
    ...cells.map((cell) => element('td', cell?.best ? 'cozy-after-best' : '', String(cell?.value ?? cell))));
}

function boardTeam({ name, note = '', ours, players }, columns) {
  const heads = columns.map((column) => element('th', '', column));
  for (const head of heads) head.scope = 'col';
  return element('table', ours ? 'cozy-after-ours' : '',
    element('caption', '', element('b', '', name), element('span', '', note)),
    element('thead', '', element('tr', '', ...heads)),
    element('tbody', '', ...players.map(boardRow)));
}

// `theme` is the game's own look: `css` is added after the rules above, and `art` is an element drawn behind the panel.
export function createAfterMatch({ root = document.body, accent = '', theme = {}, signedIn = true, onAgain, againLabel = 'Play again', onLobby, lobbyLabel = 'Change match', onLeave, leaveLabel = 'Return to lobby' }) {
  const style = element('style', '', STYLE + (theme.css || ''));
  const report = element('div', 'cozy-after-box');
  const waiting = element('p', '');
  const play = element('button', 'cozy-after-play', againLabel);
  const lobby = element('button', '', lobbyLabel);
  const leave = element('button', '', leaveLabel);
  const honours = element('div', 'cozy-after-box cozy-after-awards');
  const board = element('div', 'cozy-after-box cozy-after-board');
  const panel = element('section', 'cozy-after', report, element('div', 'cozy-after-box cozy-after-next', waiting, play, lobby, leave), honours, board);
  panel.setAttribute('aria-label', 'After the match');
  panel.tabIndex = -1;
  panel.hidden = true;
  if (theme.art) {
    const art = element('div', 'cozy-after-art', theme.art);
    art.setAttribute('aria-hidden', 'true');
    panel.prepend(art);
  }
  if (accent) panel.style.setProperty('--after-accent', accent);
  // A browser draws only the full-screen element and what is inside it.
  const place = () => {
    const full = document.fullscreenElement;
    const flat = full?.matches('canvas, video, iframe');
    if (flat) document.exitFullscreen();
    const home = !full || flat || full.contains(root) ? root : full;
    if (panel.parentNode !== home) home.append(style, panel);
  };
  root.append(style, panel);
  let timer = 0;
  let focused = null;
  let listed = null;
  honours.hidden = true;
  board.hidden = true;

  const again = () => {
    clearInterval(timer);
    play.disabled = true;
    onAgain?.();
  };
  play.type = 'button';
  lobby.type = 'button';
  lobby.hidden = !onLobby;
  leave.type = 'button';
  leave.hidden = !onLeave;
  leave.addEventListener('click', (event) => onLeave(event));
  play.addEventListener('click', again);
  lobby.addEventListener('click', () => { lobby.disabled = true; onLobby(); });
  // Games listen for keys on the page, so a key pressed here must stop here. A release goes through: the key may
  // have been held since the match.
  panel.addEventListener('keydown', (event) => event.stopPropagation());
  document.addEventListener('fullscreenchange', () => {
    if (panel.hidden || !panel.isConnected) return;
    place();
    panel.focus();
  });

  function list(everyone) {
    listed = everyone;
    board.hidden = !everyone;
    if (!everyone) return;
    const { title = '', line = '', columns, teams } = everyone;
    const tables = element('div', 'cozy-after-teams', ...teams.map((team) => boardTeam(team, columns)));
    tables.tabIndex = 0;
    tables.setAttribute('role', 'region');
    tables.setAttribute('aria-label', 'Scoreboard');
    board.replaceChildren(...[title && element('h3', '', title), line && element('p', 'cozy-after-dim', line), tables].filter(Boolean));
  }

  // The player's own row, also when it is far down the list.
  function findMe() {
    const me = board.querySelector('.cozy-after-me');
    const tables = board.querySelector('.cozy-after-teams');
    if (me && me.offsetTop + me.offsetHeight > tables.clientHeight) tables.scrollTop = me.offsetTop - tables.clientHeight / 2;
  }

  // `match` is what the page passed to the match saver. `saved` is its reply, false when there is nothing to save, or a sentence
  // that says why it was not saved. `rank` is for games with their own rank.
  // `board` lists everyone: { title, line, columns, teams: [{ name, note, ours, players: [{ name, tag, me, cells }] }] }.
  // The first column is the name and `cells` fill the rest. The same object again leaves the list as it is.
  // `awards` are the match's own prizes, whoever won them: { label, winner, mine }.
  // `news` is one line on how the match went, `highlights` ({ label, value, best }) and `feature` (an element) are what made it this game's own.
  function show(match, { saved, rank = saved?.rank, rows = matchRows(match), title = TITLES[match.result] || 'Match over', news = '', note = '', highlights = [], feature = null, awards = [], board: everyone = null } = {}) {
    panel.dataset.result = match.result || '';
    if (everyone !== listed) list(everyone);
    honours.hidden = !awards.length;
    honours.replaceChildren(element('h3', '', 'Awards'), element('dl', '', ...awards.map(({ label, winner, mine }) => {
      const line = element('div', mine ? 'mine' : '', element('dt', '', label), element('dd', '', winner));
      line.title = `${label}: ${winner}`;
      return line;
    })));
    const numbers = element('dl', '');
    for (const [label, value] of rows) numbers.append(element('div', '', element('dt', '', label), element('dd', '', value)));
    const top = element('dl', 'cozy-after-highlights');
    for (const { label, value, best } of highlights) {
      top.append(element('div', best ? 'best' : '', element('dt', '', best ? `${label} (your best)` : label), element('dd', '', String(value))));
    }
    report.replaceChildren(...[
      element('h2', '', title), news && element('p', 'cozy-after-news', news), feature,
      highlights.length > 0 && top, rows.length > 0 && numbers, rank && rankBox(rank), note && element('p', 'cozy-after-note', note), savedLine(saved, signedIn),
    ].filter(Boolean));
  }

  return {
    show,
    // Changes what comes next while the panel stays up. A label of '' hides that button.
    offer({ note = '', again: next = againLabel, lobby: other = lobbyLabel }) {
      waiting.textContent = note;
      waiting.hidden = !note;
      play.textContent = next;
      play.hidden = !next || !onAgain;
      lobby.textContent = other;
      lobby.hidden = !other || !onLobby;
      findMe();
    },
    // `seconds` starts the next match by itself. `waitingFor` hides Play again, for a guest whose host decides.
    open({ seconds = 0, waitingFor = '' } = {}) {
      clearInterval(timer);
      let left = seconds;
      const tick = () => {
        waiting.textContent = waitingFor || (seconds ? `Next match in ${Math.max(0, left)} seconds` : '');
        if (seconds && left <= 0) again();
        left -= 1;
      };
      play.disabled = false;
      play.hidden = Boolean(waitingFor) || !onAgain;
      lobby.disabled = false;
      tick();
      waiting.hidden = !waiting.textContent;
      if (seconds) timer = setInterval(tick, 1000);
      if (panel.hidden) focused = document.activeElement;
      place();
      panel.hidden = false;
      findMe();
      if (document.pointerLockElement) document.exitPointerLock();
      // Not a button: the player may still be pressing jump, and Space would start the next match.
      panel.focus();
    },
    close() {
      clearInterval(timer);
      if (panel.hidden) return;
      panel.hidden = true;
      focused?.focus?.();
    },
  };
}
