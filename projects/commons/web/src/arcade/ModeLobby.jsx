import React, {useState} from 'react';
import {Gamepad2, Users, Trophy, Wrench, Keyboard, UserRound, ChevronRight, LayoutGrid, Star, X, Info, Play} from 'lucide-react';
import {Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle} from '@/components/ui/dialog';
import {Link} from 'react-router-dom';
import {playerAssetUrl} from './playerOrigin';
import ModeArt from './ModeArt';
import RecipesShelf from './RecipesShelf';

function resolveThumb(game) {
  return playerAssetUrl(game?.thumb_url);
}

const LOBBY_PATHS = {'halo-ce': '/arcade/halo', openbf: '/arcade/openbf', bo1: '/arcade/bo1', 'minecraft-beta': '/arcade/minecraft'};

function modeLink(id) {
  if (LOBBY_PATHS[id]) return LOBBY_PATHS[id];
  return '/arcade?game=' + encodeURIComponent(id);
}

function isClassic(game) {
  return game?.kind === 'flash' || game?.kind === 'wasm' || game?.kind === 'web_bundle' || game?.group === 'Classic Games';
}

function isXbox(game) {
  return game?.kind === 'web_bundle';
}

function BlockBoard() {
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

const CLASSICS = {
  'armor-mayhem': {
    genre: 'Action', by: 'Louissi', site: 'Armor Games', year: 2011,
    summary: 'Fight for control of energy crystals in low-gravity arenas.',
    controls: {Move: 'A / D', Jump: 'W', 'Pick up': 'S', 'Aim & fire': 'Mouse', Switch: 'Q', Orders: 'E', Scoreboard: 'R', Adrenaline: 'Space', Pause: 'Esc'},
  },
  'boxhead-2play': {
    genre: 'Survival', by: 'Sean Cooper', site: 'Crazy Monkey Games', year: 2007,
    summary: 'Survive wave after wave of zombies, solo or with a friend.',
    controls: {'Player 1': 'Arrow keys', 'P1 fire': '/', 'P1 switch': ', / .', 'Player 2': 'W A S D', 'P2 fire': 'Space', 'P2 switch': 'Q / E', Pause: 'P'},
  },
  'strike-force-heroes-2': {
    genre: 'Action', by: 'Sky9 Games', site: 'Armor Games', year: 2013,
    summary: 'Build a squad of five soldier classes and take on the campaign.',
    controls: {Move: 'A / D', Jump: 'W / ↑', Crouch: 'S / ↓', 'Aim & fire': 'Mouse', Reload: 'R / Right click', Switch: 'Q / Shift', Killstreak: 'E / Ctrl'},
  },
  'halo-ce': {
    genre: 'Xbox · FPS', by: 'Bungie · OpenCE', site: 'WebGL 2', year: 2001,
    summary: 'Multiplayer System Link with friends and the full 10-mission Campaign in your browser with cloud saves.',
    highlights: ['System Link multiplayer', '10-mission Campaign', 'Cloud saves'],
    controls: {Move: 'W A S D', 'Aim & fire': 'Mouse / Click', Jump: 'Space', Crouch: 'C / Ctrl', 'Interact / Use': 'E / Tab', Reload: 'R', Grenade: 'G / Right click', Melee: 'F', Pause: 'Esc'},
  },
  openbf: {
    genre: 'Xbox · Shooter', by: 'openbf contributors', site: 'WebGPU', year: 2004,
    renderer: 'WebGPU',
    summary: 'Instant Action and online Conquest across both eras with up to 8 players, AI bots and cloud saves.',
    highlights: ['Online rooms for 8', 'Clone Wars & Galactic Civil War', 'AI bots', 'Cloud saves'],
    controls: {Move: 'W A S D', 'Aim & fire': 'Mouse / Click', Jump: 'Space', Crouch: 'C', 'Enter vehicle': 'E', Reload: 'R', Grenade: 'G', Zoom: 'Right click', Scoreboard: 'Tab', Pause: 'Esc'},
  },
  bo1: {
    genre: 'Xbox 360 · System Link', by: 'Cozy Fridge · Native Windows · WebGPU', site: 'WebGPU / Native', year: 2010,
    renderer: 'WebGPU',
    summary: 'Zombies (4P) and Multiplayer (18P) over System Link. Instant Cozy Fridge 8 MiB chunked streaming (bo1-game + bo1-tu11), Local Native Windows (bo1zm.exe, 4P split-screen), or Browser WebGPU with local ISO + TU11 OPFS fallback.',
    highlights: ['Cozy Fridge chunked streaming (bo1-game + bo1-tu11)', 'Local Native Windows (bo1zm.exe · 4P split-screen)', 'Browser WebGPU + OPFS fallback', '10.36.0.0/24 System Link relay'],
    controls: {Move: 'W A S D', 'Aim & fire': 'Mouse / Click', Jump: 'Space', Crouch: 'C / Ctrl', Reload: 'R', Interact: 'F', Grenade: 'G', 'ADS / Aim': 'Right click', Scoreboard: 'Tab', Drawer: 'F9'},
  },
  'minecraft-beta': {
    genre: 'Survival · Friends Server', by: 'Mojang · Project Poseidon', site: 'Native Prism Launcher', year: 2011,
    summary: 'Classic Beta 1.7.3 survival with Cozy Commons allowlist and instant scale-to-zero hibernation.',
  },
};

const BO1_ENTRY = {
  id: 'bo1',
  title: 'Call of Duty: Black Ops (BO1)',
  kind: 'server',
  group: 'Friends Servers',
};

const MINECRAFT_BETA_ENTRY = {
  id: 'minecraft-beta',
  title: 'Minecraft Beta 1.7.3',
  kind: 'server',
  group: 'Friends Servers',
};

function rendererOf(game) {
  return CLASSICS[game?.id]?.renderer || 'WebGL 2';
}

function xboxBadge(game) {
  return game.coop ? rendererOf(game) + ' · Co-op' : rendererOf(game);
}
const MODES = {
  sprint: ['40 lines', 'Clear 40 lines as fast as you can.'],
  marathon: ['High score', 'Keep clearing lines as the speed climbs.'],
  battle: ['Versus CPU', 'Send garbage and outlast your rival.'],
  'shell-practice': ['Coaching v2', 'Train finesse, openers and more.'],
  'battle-practice': ['Sparring', 'Pick a bot and play with solid garbage.'],
  practice: ['Live coach', 'Get hints on where to place each piece.'],
};
export function rstrisHubFor(games) {
  const shell = games.some(game => game.shell);
  if (!shell && (games.length < 2 || !games.some(game => MODES[game.id]))) return null;
  const thumb = games.find(game => game.id === 'sprint' && game.thumb_url)?.thumb_url;
  return {id: 'rstris', title: 'Tetris Friends', shell, ...(thumb ? {thumb_url: thumb} : {}),
    description: 'Stack blocks, clear lines and challenge a friend or the computer.'};
}

const KEYS = {Move: '← / →', 'Soft drop': '↓', 'Hard drop': 'Space', Rotate: 'X / Z', Hold: 'C', Pause: 'Esc / P'};

function Cover({game, transparent = false}) {
  const thumb = resolveThumb(game);
  return <span className="portal-cover" data-mode={game.id}>
    {game.id === 'rstris' && !thumb ? <BlockBoard /> :
      <ModeArt mode={game.id === 'shell-practice' ? 'practice' : game.id === 'rstris' ? 'sprint' : game.id} kind={game.kind} coop={game.coop} thumb={thumb} transparent={transparent} />}
  </span>;
}

function GameCard({game, modeCount, onLaunch, launching}) {
  const info = CLASSICS[game.id];
  const mode = MODES[game.id];
  const directShell = Boolean(game.id === 'rstris' && game.shell && onLaunch);
  const badge = isXbox(game)
    ? xboxBadge(game)
    : game.id === 'bo1' ? 'Fridge · WebGPU · Native'
    : game.id === 'minecraft-beta' ? 'Cozy Allowlist'
    : game.coop ? '2P Co-op' : game.id === 'rstris' ? modeCount + (modeCount === 1 ? ' mode' : ' modes') : null;
  function handleClick(event) {
    if (!directShell || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (!launching) onLaunch(game.id);
  }
  return <li>
    <Link className="portal-card" to={modeLink(game.id)} aria-label={game.title} onClick={handleClick}>
      <Cover game={game} />
      <span className="portal-card-head">
        <strong>{game.title}</strong>
        {badge && <span className="portal-tag">{badge}</span>}
      </span>
      <span className="portal-summary">{info?.summary || game.description || mode?.[1]}</span>
      <span className="portal-card-foot">
        <span>{info ? info.genre + ' · ' + info.year : mode?.[0] || game.group || 'Puzzle'}</span>
        <span>{directShell ? 'Play now' : 'View game'} <ChevronRight size={14} /></span>
      </span>
    </Link>
  </li>;
}

const GUEST_SPOTLIGHT = {id: 'halo-ce', title: 'Halo: Combat Evolved', kind: 'web_bundle', coop: true};

function SpotlightActions({game, guest, signInHref, onPlay, launching}) {
  if (guest) {
    return <a className="portal-spot-play" href={signInHref}><Play size={16} aria-hidden="true" />Sign in to play</a>;
  }
  if (!isXbox(game) && LOBBY_PATHS[game.id]) {
    return <Link className="portal-spot-play" to={LOBBY_PATHS[game.id]}>
      <Play size={16} aria-hidden="true" />Open Lobby
    </Link>;
  }
  return <button type="button" className="portal-spot-play" disabled={launching} onClick={() => onPlay(game.id)}>
    <Play size={16} aria-hidden="true" />{launching ? 'Starting…' : 'Play now'}
  </button>;
}

function XboxSpotlight({games, guest, signInHref, onPlay, launching}) {
  const [picked, setPicked] = useState(0);
  const [open, setOpen] = useState(false);
  const game = games[Math.min(picked, games.length - 1)];
  const info = CLASSICS[game.id];
  const highlights = info?.highlights || [rendererOf(game), ...(game.coop ? ['Multiplayer'] : [])];
  const actions = <SpotlightActions game={game} guest={guest} signInHref={signInHref} onPlay={onPlay} launching={launching} />;
  return <section className="portal-spotlight" aria-labelledby="portal-spotlight-title">
    <button type="button" className="portal-spot-art" onClick={() => setOpen(true)} aria-label={'About ' + game.title}>
      <Cover game={game} />
    </button>
    <div className="portal-spot-copy">
      <p className="portal-spot-eyebrow"><Star size={14} aria-hidden="true" />Featured · Xbox Games</p>
      <h2 id="portal-spotlight-title">{game.title}</h2>
      <p className="portal-spot-summary">{info?.summary || game.description}</p>
      <ul className="portal-spot-chips">{highlights.map(item => <li key={item}>{item}</li>)}</ul>
      <div className="portal-spot-actions">
        {actions}
        {!guest && isXbox(game) && LOBBY_PATHS[game.id] && (
          <Link className="portal-spot-more" to={LOBBY_PATHS[game.id]}>
            <Users size={16} aria-hidden="true" />Multiplayer Lobby
          </Link>
        )}
        <button type="button" className="portal-spot-more" onClick={() => setOpen(true)}><Info size={16} aria-hidden="true" />Game info</button>
      </div>
      {guest && <p className="portal-spot-note">Xbox Games need a Cozy Commons account for cloud saves.</p>}
      {games.length > 1 && <nav className="portal-spot-picker" aria-label="Xbox Games">
        {games.map((item, index) => <button type="button" key={item.id} aria-pressed={item === game} onClick={() => setPicked(index)}>
          <Cover game={item} /><span>{item.title}</span>
        </button>)}
      </nav>}
    </div>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogBackdrop className="portal-spot-backdrop" />
      <DialogContent className="portal-spot-dialog max-w-3xl p-0 gap-0 border-0 bg-transparent shadow-none">
        <div className="portal-spot-dialog-art"><Cover game={game} /></div>
        <div className="portal-spot-dialog-body">
          <p className="portal-spot-eyebrow"><Star size={14} aria-hidden="true" />{game.id === 'bo1' ? 'Xbox 360 · WebGPU · Native' : 'Xbox · ' + rendererOf(game)}</p>
          <DialogTitle className="portal-spot-dialog-title">{game.title}</DialogTitle>
          {info && <p className="portal-spot-byline">{info.by} · {info.year}</p>}
          <DialogDescription className="portal-spot-dialog-summary">{info?.summary || game.description}</DialogDescription>
          <ul className="portal-spot-chips">{highlights.map(item => <li key={item}>{item}</li>)}</ul>
          {info?.controls && <dl className="portal-spot-keys">
            {Object.entries(info.controls).map(([action, value]) => <div key={action}><dt>{action}</dt><dd><kbd>{value}</kbd></dd></div>)}
          </dl>}
          <div className="portal-spot-actions">
            {actions}
            <Link className="portal-spot-more" to={modeLink(game.id)}>Game page <ChevronRight size={15} aria-hidden="true" /></Link>
          </div>
        </div>
        <DialogClose variant="ghost" size="icon" className="portal-spot-close" aria-label="Close"><X aria-hidden="true" /></DialogClose>
      </DialogContent>
    </Dialog>
  </section>;
}

function ModePicker({modes, extras, onPlay, launching}) {
  return <section className="portal-panel" aria-labelledby="portal-modes">
    <h2 id="portal-modes"><Gamepad2 />Choose a mode</h2>
    <ul className="portal-modes">
      {modes.map(mode => {
        const title = mode.id === 'shell-practice' ? 'Practice' : mode.title;
        const displayTitle = mode.id === 'battle' && title === 'Battle' ? 'Battle 2P' : title;
        const [goal, description] = MODES[mode.id];
        const cardUrl = resolveThumb({thumb_url: mode.card_url});
        const contents = cardUrl ? <>
          <span className="portal-notris-sprite" style={{'--card-sprite': `url(${cardUrl})`}} aria-hidden="true" />
          <span className="portal-notris-caption">Play {displayTitle}</span>
        </> : <>
          <strong>{displayTitle}</strong>
          <Cover game={mode.thumb_url ? {...mode, thumb_url: null} : mode} transparent />
          <span>{description}</span>
          <b>{goal}</b>
        </>;
        const cls = cardUrl ? 'portal-mode portal-mode--sprite' : 'portal-mode';
        return <li key={mode.id}>
          {mode.shell ? <button className={cls} data-mode={mode.id} aria-label={'Play ' + title} disabled={launching}
            onClick={() => onPlay(mode.id)}>{contents}</button> :
            <Link className={cls} data-mode={mode.id} to={modeLink(mode.id)} aria-label={title}>{contents}</Link>}
        </li>;
      })}
    </ul>
    {extras.length > 0 && <nav className="portal-more" aria-label="More practice">
      <strong>More practice</strong>
      {extras.map(mode => <Link key={mode.id} to={modeLink(mode.id)}>
        {mode.id === 'practice' ? 'Live coach' : mode.title}
      </Link>)}
    </nav>}
  </section>;
}

function KeyGuide({game}) {
  const keys = isClassic(game) ? CLASSICS[game.id]?.controls : KEYS;
  return <section className="portal-panel" aria-labelledby="portal-controls">
    <h2 id="portal-controls"><Keyboard />Controls</h2>
    <div className="portal-panel-body">
      {keys ? <dl className="portal-keys">
        {Object.entries(keys).map(([action, value]) => <div key={action}>
          <dt>{action}</dt><dd><kbd>{value}</kbd></dd>
        </div>)}
      </dl> : <p>{game.controls_hint || 'Use the keyboard or mouse inside the game.'}</p>}
      {!isClassic(game) && <p>Default keys. On a phone, use the buttons below the board.</p>}
    </div>
  </section>;
}

function Rooms({rooms, games, guest, canSignIn, signInHref, detail, onHost, launching, invite}) {
  const coop = games.find(game => game.coop && !isXbox(game));
  const detailCoop = Boolean(detail?.coop && !isXbox(detail));
  if (!coop && !rooms.length) return null;
  return <section className="portal-panel" aria-labelledby="portal-coop-rooms">
    <h2 id="portal-coop-rooms"><Users />Live Co-op Rooms</h2>
    <div className="portal-panel-body">
      {rooms.length ? <ul className="portal-coop-list">
        {rooms.map(room => <li key={room.room}>
          <span><strong>{room.host_name}</strong><br />{games.find(game => game.id === room.game_id)?.title || room.game_id}</span>
          <Link to={modeLink(room.game_id) + '&coop=' + encodeURIComponent(room.room) + '&role=guest'}>Join P2</Link>
        </li>)}
      </ul> : !invite && <p>No open rooms right now.</p>}
      {detailCoop ? guest ? <p>{canSignIn ? <><a href={signInHref}>Sign in</a> to</> : 'A Commons account is required to'} host or join a WebRTC room.</p> :
        <button type="button" className="portal-host" disabled={launching} onClick={onHost}>Host Co-op</button>
        : coop && <p><Link to={modeLink(coop.id)}>Play {coop.title} ›</Link></p>}
    </div>
  </section>;
}

export default function ModeLobby({
  games, hub, detail, guest, photo, canSignIn, signInHref = '/account', recentBest, history, boards,
  recipes, coopRooms, onPlayRecipe, onMode, onHost, launching, invite, guestSeat, fridge, children,
}) {
  const modes = games.filter(game => MODES[game.id] && (!hub?.shell || game.shell));
  const extras = hub?.shell ? games.filter(game => !game.shell && MODES[game.id]) : [];
  const xboxGames = games.filter(game => isXbox(game));
  const spotlight = xboxGames.length
    ? (xboxGames.some(g => g.id === 'bo1') ? xboxGames : [...xboxGames, BO1_ENTRY])
    : guest && canSignIn ? [GUEST_SPOTLIGHT] : [];
  const classicCatalog = hub
    ? [hub, ...games.filter(game => !MODES[game.id] && game.id !== hub.id && !isXbox(game))]
    : games.filter(game => !isXbox(game));
  const catalog = [...classicCatalog, ...xboxGames];
  const classic = isClassic(detail);
  const info = CLASSICS[detail?.id];
  const inRstris = hub && detail && (detail === hub || MODES[detail.id]);
  const others = catalog.filter(game => game !== (inRstris ? hub : detail));
  return <div className="arcade-portal">
    <nav className="portal-crumb" aria-label="Breadcrumb">
      <LayoutGrid size={15} /><Link to="/arcade">All games</Link>
      {inRstris && detail !== hub && <><ChevronRight size={14} /><Link to={modeLink(hub.id)}>{hub.title}</Link></>}
      {detail && <><ChevronRight size={14} /><Link to={modeLink(detail.id)} aria-current="page">{detail.title}</Link></>}
    </nav>
    {!detail && spotlight.length > 0 && <XboxSpotlight games={spotlight} guest={guest} signInHref={signInHref} onPlay={onMode} launching={launching} />}
    <div className="portal-columns">
      <div className="portal-main">
        {!detail && classicCatalog.length > 0 && <section className="portal-panel portal-catalog" aria-labelledby="portal-games">
          <h2 id="portal-games"><Gamepad2 />Classic Games <span aria-hidden="true">{classicCatalog.length} {classicCatalog.length === 1 ? 'game' : 'games'}</span></h2>
          <ul className="portal-grid">{classicCatalog.map(game => <GameCard key={game.id} game={game} modeCount={modes.length} onLaunch={onMode} launching={launching} />)}</ul>
        </section>}
        {!detail && catalog.length > 0 && <section className="portal-panel portal-catalog" aria-labelledby="portal-servers">
          <h2 id="portal-servers"><Users />Friends Servers <span aria-hidden="true">{xboxGames.some(g => g.id === 'bo1') ? '1 server' : '2 lobbies'}</span></h2>
          <ul className="portal-grid">
            <GameCard game={MINECRAFT_BETA_ENTRY} modeCount={0} />
            {!xboxGames.some(g => g.id === 'bo1') && <GameCard game={BO1_ENTRY} modeCount={0} />}
          </ul>
        </section>}
        {guestSeat}
        {!detail && fridge}
        {detail ? <section className="portal-panel portal-detail" aria-labelledby="portal-title">
          <h2 id="portal-title"><Gamepad2 />{detail.title}</h2>
          <div className="portal-feature">
            <Cover game={detail} />
            <div>
              <strong>{isXbox(detail) ? 'Xbox · ' + rendererOf(detail) : classic ? (detail.kind === 'wasm' ? 'Rust / WASM' : 'Classic Flash') : detail === hub ? (hub.shell ? 'Play from the hub' : 'Puzzle') : MODES[detail.id]?.[0]}
                {detail.coop && (isXbox(detail) ? ' · Multiplayer & Campaign' : ' · 2P WebRTC Co-op')}</strong>
              {info && <p className="portal-byline">{info.by} · {info.site}, {info.year}</p>}
              <p>{detail === hub && hub.shell ? 'Choose a mode in the game, check your stats or invite a friend. You can also start a mode below.' : info?.summary || detail.description || MODES[detail.id]?.[1]}</p>
              {detail.id === 'boxhead-2play' && <p>Pick Cooperative or Death Match for two players. Use Controls on the room screen to change keys.</p>}
              {(detail !== hub || hub.shell) && <div className="portal-play">{children}</div>}
            </div>
          </div>
        </section> : !catalog.length && <div className="portal-panel portal-panel-body">{children}</div>}
        {hub && detail === hub && <ModePicker modes={modes} extras={extras} onPlay={onMode} launching={launching} />}
        {detail && !classic && (history || (guest && canSignIn && <section className="portal-panel">
          <h2><Trophy />Your runs</h2>
          <div className="portal-panel-body"><a href={signInHref}>Sign in</a> to track your personal bests and recent runs.</div>
        </section>))}
        {boards}
        {detail && others.length > 0 && <section className="portal-panel">
          <h2><LayoutGrid />More games</h2>
          <ul className="portal-related">{others.map(game => <li key={game.id}>
            <Link to={modeLink(game.id)}><Cover game={game} />{game.title}</Link>
          </li>)}</ul>
        </section>}
      </div>
      <aside className="portal-rail">
        <section className="portal-panel" aria-labelledby="portal-player">
          <h2 id="portal-player"><UserRound />Player Card</h2>
          <div className="portal-panel-body">
            <div className="portal-identity">
              {photo ? <img src={photo} width="42" height="42" alt="" /> : <span className="portal-avatar" aria-hidden="true">
                <svg viewBox="0 0 18 18" shapeRendering="crispEdges"><path fill="#092749" d="M4 2h10v2h2v9h-3v2h3v3H2v-3h3v-2H2V4h2z"/>
                  <path fill="#ffcd82" d="M4 7h4V5h2v2h4v5h-3v2H7v-2H4z"/><path fill="#123055" d="M6 8h1v2H6zm5 0h1v2h-1z"/>
                  <path fill="#f4583d" d="M4 3h9v2H4zm-1 2h4v2H3zm2 10h8v3H5z"/></svg>
              </span>}
              <div><strong>{guest ? 'Welcome, guest' : 'Welcome back'}</strong>
                {guest ? canSignIn && <a href={signInHref}>Sign in</a> : <a href="/account">Edit profile</a>}</div>
            </div>
            <p>{guest ? 'Guest runs aren’t saved.' : 'Your runs and settings are saved.'}</p>
            {!guest && (!detail || inRstris || detail.id === 'sprint') && <p className="portal-best">
              <strong>Best recent Sprint</strong> {recentBest == null ? 'No 40-line finishes yet.' : <span>{(recentBest / 1000).toFixed(2)} s</span>}
            </p>}
          </div>
        </section>
        {detail && <KeyGuide game={detail} />}
        <Rooms rooms={coopRooms} games={games} detail={detail} guest={guest} canSignIn={canSignIn} signInHref={signInHref} onHost={onHost} launching={launching} invite={invite} />
        {recipes.length ? <RecipesShelf recipes={recipes} onPlayRecipe={onPlayRecipe} launching={launching} /> :
          <section className="portal-panel"><h2><Wrench />Mods &amp; Previews</h2>
            <div className="portal-panel-body">No builds available right now.</div>
          </section>}
      </aside>
    </div>
  </div>;
}
