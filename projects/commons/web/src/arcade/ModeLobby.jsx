import React from 'react';
import {Link} from 'react-router-dom';
import {getUrl} from '../api';
import ModeArt from './ModeArt';
import RecipesShelf from './RecipesShelf';

function resolveThumb(game) {
  const raw = game?.thumb_url;
  if (!raw || typeof raw !== 'string') return null;
  if (!raw.startsWith('/')) return null;
  try {
    return getUrl().replace(/\/+$/, '') + raw;
  } catch {
    return raw;
  }
}

const MODES = {
  sprint: {group: 'Solo', description: 'Clear 40 lines as fast as you can.'},
  marathon: {group: 'Solo', description: 'Build a high score as the pace climbs.'},
  battle: {group: 'Versus CPU', description: 'Outlast the built-in opponent.'},
  'battle-practice': {group: 'Versus CPU', description: 'Spar with distinct bots and solid garbage.'},
  'shell-practice': {group: 'Practice', description: 'Play the in-game drills and free play.'},
  practice: {group: 'Practice', description: 'Get live hints from the hosted coach.'},
};

const RSTRIS_GROUPS = ['Solo', 'Versus CPU', 'Practice', 'More games'];

function modeLink(id) {
  return '/arcade?game=' + encodeURIComponent(id);
}

function isClassic(game) {
  return game?.kind === 'flash' || game?.kind === 'wasm' || game?.group === 'Classic Games';
}

function rstrisGroup(game) {
  if (game.group && game.group !== 'Classic Games') return game.group;
  return MODES[game.id]?.group ?? 'More games';
}

function gameDescription(game) {
  return game?.description || MODES[game?.id]?.description || '';
}

function SprintBoard() {
  const pieces = [
    [0, 11, '#33d7fe'], [1, 11, '#33d7fe'], [2, 11, '#33d7fe'], [3, 11, '#33d7fe'],
    [4, 11, '#ffd65d'], [5, 11, '#ffd65d'], [4, 10, '#ffd65d'], [5, 10, '#ffd65d'],
    [6, 11, '#8ee64f'], [7, 11, '#8ee64f'], [8, 11, '#468fff'], [9, 11, '#468fff'],
    [7, 10, '#8ee64f'], [8, 10, '#8ee64f'], [9, 10, '#468fff'], [9, 9, '#468fff'],
    [3, 5, '#d280f4'], [4, 5, '#d280f4'], [5, 5, '#d280f4'], [4, 4, '#d280f4'],
  ];
  return <svg className="portal-board-art" viewBox="0 0 160 144" width="240" height="216" aria-hidden="true">
    <rect x="25" y="9" width="108" height="127" rx="12" fill="#102b45" />
    <rect x="29" y="13" width="100" height="119" rx="9" fill="#f5fbff" />
    <rect x="40" y="19" width="80" height="105" rx="3" fill="#132536" />
    <path d="M48 24v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96M40 32h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80" stroke="#294157" fill="none" />
    <rect x="5" y="29" width="30" height="29" rx="5" fill="#0d2c4a" stroke="#f3faff" strokeWidth="2" />
    <path d="M11 40h16v5H11zm5-5h6v5h-6z" fill="#fc885c" />
    <rect x="124" y="29" width="30" height="62" rx="5" fill="#0d2c4a" stroke="#f3faff" strokeWidth="2" />
    <path d="M131 41h16v5h-16zm0 15h10v10h-10zm0 23h10v5h-10zm6-5h10v5h-10z" fill="#a6f380" />
    {pieces.map(([x,y,color]) => <g key={x + ',' + y} transform={'translate(' + (40+x*8) + ' ' + (24+y*8) + ')'} shapeRendering="crispEdges">
      <rect width="7.5" height="7.5" fill={color} />
      <path d="M1 7V1h6" stroke="#fff" strokeOpacity=".65" fill="none" />
    </g>)}
  </svg>;
}

function GameCard({game, selected}) {
  const desc = gameDescription(game);
  return <li>
    <Link className="portal-card" to={modeLink(game.id)} data-mode={game.id} data-kind={game.kind || undefined}
      aria-current={selected === game.id ? 'page' : undefined} aria-label={game.title}>
      <span className="portal-tile">
        <strong>{game.title}{game.coop && <em className="portal-coop-pill">2P Co-op</em>}</strong>
        <ModeArt mode={game.id === 'shell-practice' ? 'practice' : game.id === 'rstris' ? 'sprint' : game.id} kind={game.kind} coop={game.coop} thumb={resolveThumb(game)} transparent />
        {desc && <span>{desc}</span>}
      </span>
      <span className="portal-card-link">Play {game.title}</span>
    </Link>
  </li>;
}

function GameShelf({games, selected}) {
  // Keep Classic Flash/WASM games in their own dedicated shelf completely separate
  // from Rstris Friends. When the unified BlocksShell is active, present Rstris
  // Friends as one single-pane hub card (with optional quick-jump links) instead
  // of scattering every sub-mode into separate game pages.
  const classicGames = games.filter(isClassic);
  const rstrisGames = games.filter(game => !isClassic(game));
  const shellModes = rstrisGames.filter(game => game.shell);
  const unifiedShell = shellModes.length > 0;
  const rstrisHubCard = {
    id: 'rstris',
    title: 'Rstris Friends',
    shell: true,
    description: 'All modes in one hub: Sprint, Marathon, Battle, Coaching drills, and 2P Friend Rooms.',
  };

  return <>
    {classicGames.length > 0 && <section className="portal-shelf portal-shelf-classic" aria-labelledby="portal-classic-games">
      <h2 id="portal-classic-games">Classic Games</h2>
      <ul className="portal-classic-grid">
        {classicGames.map(game => <GameCard key={game.id} game={game} selected={selected} />)}
      </ul>
    </section>}
    {rstrisGames.length > 0 && <section className="portal-shelf portal-shelf-rstris" aria-labelledby="portal-rstris-games">
      <h2 id="portal-rstris-games">Rstris Friends</h2>
      {unifiedShell ? <div className="portal-rstris-unified">
        <ul className="portal-classic-grid">
          <GameCard game={rstrisHubCard} selected={selected} />
        </ul>
        <nav className="portal-rstris-jumps" aria-label="Direct Rstris mode links">
          <span>Quick jump:</span>
          {shellModes.map(mode => <Link key={mode.id} to={modeLink(mode.id)} className={selected === mode.id ? 'active' : undefined}>
            {mode.id === 'shell-practice' ? 'Practice' : mode.title}
          </Link>)}
        </nav>
      </div> : <div className="portal-groups">
        {RSTRIS_GROUPS.map(group => {
          const entries = rstrisGames.filter(game => rstrisGroup(game) === group);
          return entries.length > 0 && <section key={group} className="portal-group" aria-label={group}>
            <h3>{group}</h3>
            <ul>
              {entries.map(game => <GameCard key={game.id} game={game} selected={selected} />)}
            </ul>
          </section>;
        })}
      </div>}
    </section>}
  </>;
}

export default function ModeLobby({
  games,
  featured,
  detail,
  guest,
  photo,
  canSignIn,
  recentBest,
  recipes = [],
  coopRooms = [],
  onPlayRecipe,
  launching = false,
  children,
}) {
  const game = detail || featured;
  const sprint = game?.id === 'sprint' || game?.id === 'rstris';
  const classic = isClassic(game);
  const desc = gameDescription(game);
  const eyebrow = detail
    ? (detail.kind === 'wasm' ? 'Rust / WASM' : detail.kind === 'flash' ? 'Classic Flash' : 'Rstris Friends')
    : 'Featured Game';
  return <div className="arcade-portal">
    {detail && <p className="portal-crumb"><Link to="/arcade">Game List</Link> / {detail.title}</p>}
    <div className="portal-columns">
      <section className="portal-feature" data-mode={game?.id} data-kind={game?.kind || undefined} aria-label={detail ? detail.title : 'Featured game'}>
        {sprint ? <SprintBoard /> : game && <div className="portal-feature-art">
          <ModeArt mode={game.id === 'shell-practice' ? 'practice' : game.id === 'rstris' ? 'sprint' : game.id} kind={game.kind} coop={game.coop} thumb={resolveThumb(game)} transparent />
        </div>}
        <div className="portal-feature-copy">
          <p className="portal-eyebrow">{eyebrow}{game?.coop && ' · 2P WebRTC Co-op'}</p>
          <h2>{game?.title ?? 'Game List'}</h2>
          {desc && <p>{desc}</p>}
          <div className="portal-play">{children}</div>
          {!detail && game?.id === 'sprint' && <Link className="portal-details" to={modeLink('sprint')}>About Sprint</Link>}
        </div>
      </section>
      <aside className="portal-rail">
        <section className="portal-panel" aria-labelledby="portal-player">
          <h2 id="portal-player">Player Card</h2>
          <div className="portal-panel-body">
            <div className="portal-identity">
              {photo ? <img src={photo} width="32" height="32" alt="" /> : <span className="portal-player-pip" aria-hidden="true">◆</span>}
              <strong>{guest ? 'Welcome, guest' : 'Welcome back'}</strong>
            </div>
            {guest ? <p>{canSignIn && <><a href="/account">Sign in</a> to save your scores. </>}Guest runs aren't saved.</p> :
              <p><a href="/account">Edit profile</a> · Your runs and settings are saved.</p>}
            {!guest && (!detail || sprint) && <div className="portal-best">
              <strong>Best recent Sprint</strong>
              <span>{recentBest == null ? 'No 40-line finishes yet.' : (recentBest / 1000).toFixed(2) + ' s'}</span>
            </div>}
          </div>
        </section>
        {Array.isArray(coopRooms) && coopRooms.length > 0 && <section className="portal-panel" aria-labelledby="portal-coop-rooms">
          <h2 id="portal-coop-rooms">Live Co-op Rooms</h2>
          <div className="portal-panel-body">
            <ul className="portal-coop-list">
              {coopRooms.map(room => <li key={room.room}>
                <span><strong>{room.host_name}</strong> · {room.game_id}</span>
                <Link to={`/arcade?game=${encodeURIComponent(room.game_id)}&coop=${encodeURIComponent(room.room)}&role=guest`}>Join P2</Link>
              </li>)}
            </ul>
          </div>
        </section>}
        {detail && <section className="portal-panel" aria-labelledby="portal-controls">
          <h2 id="portal-controls">Controls</h2>
          <div className="portal-panel-body">
            {classic ? <p>{detail.controls_hint || 'Use keyboard or mouse directly inside the game stage.'}</p> : <>
              <dl className="portal-keys">
                <dt>Move</dt><dd>← / →</dd>
                <dt>Soft drop</dt><dd>↓</dd>
                <dt>Hard drop</dt><dd>Space</dd>
                <dt>Rotate</dt><dd>X / Z</dd>
                <dt>Hold</dt><dd>C</dd>
                <dt>Pause</dt><dd>Esc / P</dd>
              </dl>
              <p>Default keys. On a phone, use the buttons below the board.</p>
            </>}
          </div>
        </section>}
      </aside>
    </div>
    <GameShelf games={games} selected={detail?.id} />
    <RecipesShelf recipes={recipes} onPlayRecipe={onPlayRecipe} launching={launching} />
  </div>;
}
