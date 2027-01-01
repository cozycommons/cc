import React, {useRef, useState} from 'react';
import {Gamepad2, Users, Trophy, Keyboard, UserRound, ChevronRight, LayoutGrid, Play} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {ArcadeLink as Link, useArcadeNavigate} from './PackagePreview.jsx';
import { SignInLink } from './ArcadeSignIn.jsx';
import ArcadeSubNav from './ArcadeSubNav';
import GameCover from './GameCover';
import RecipesShelf from './RecipesShelf';
import {GAME_INFO, MODES, asListed, gameLink, groupSeries, isClassic, isKids, isXbox, rendererOf, resolveThumb, gamesIn, seriesOf} from './games';

const KEYS = {Move: '← / →', 'Soft drop': '↓', 'Hard drop': 'Space', Rotate: 'X / Z', Hold: 'C', Pause: 'Esc / P'};

function ModePicker({modes, extras, onPlay, launching, ready}) {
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
          <GameCover game={mode.thumb_url ? {...mode, thumb_url: null} : mode} transparent />
          <span>{description}</span>
          <b>{goal}</b>
        </>;
        const cls = cardUrl ? 'portal-mode portal-mode--sprite' : 'portal-mode';
        return <li key={mode.id}>
          {mode.shell ? <button className={cls} data-mode={mode.id} aria-label={'Play ' + title} disabled={launching || !ready}
            onClick={() => onPlay(mode.id)}>{contents}</button> :
            <Link className={cls} data-mode={mode.id} to={gameLink(mode.id)} aria-label={title}>{contents}</Link>}
        </li>;
      })}
    </ul>
    {extras.length > 0 && <nav className="portal-more" aria-label="More practice">
      <strong>More practice</strong>
      {extras.map(mode => <Link key={mode.id} to={gameLink(mode.id)}>
        {mode.id === 'practice' ? 'Live coach' : mode.title}
      </Link>)}
    </nav>}
  </section>;
}

function KeyGuide({game}) {
  const keys = isClassic(game) ? GAME_INFO[game.id]?.controls : KEYS;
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

function Rooms({rooms, games, guest, canSignIn, detail, onHost, launching, invite}) {
  const navigate = useArcadeNavigate();
  const [roomCode, setRoomCode] = useState('');
  const codeInputRef = useRef(null);
  const coop = games.find(game => game.coop && !isXbox(game));
  const detailCoop = Boolean(detail?.coop && !isXbox(detail));
  const joinGameId = detailCoop ? detail.id : coop?.id || rooms[0]?.game_id || '';
  if (!rooms.length && !invite && !detailCoop) return null;

  function joinByCode(event) {
    event.preventDefault();
    if (launching || !joinGameId) return;
    const code = roomCode.trim().toLowerCase();
    if (!code) {
      codeInputRef.current?.focus();
      return;
    }
    navigate(`${gameLink(joinGameId)}&coop=${encodeURIComponent(code)}&role=guest`);
  }

  return <section className="portal-panel" aria-labelledby="portal-coop-rooms">
    <h2 id="portal-coop-rooms"><Users />Live Co-op Rooms</h2>
    <div className="portal-panel-body">
      {rooms.length > 0 && <ul className="portal-coop-list">
        {rooms.map(room => <li key={room.room}>
          <span><strong>{room.host_name}</strong><br />{games.find(game => game.id === room.game_id)?.title || room.game_id}</span>
          <Link to={gameLink(room.game_id) + '&coop=' + encodeURIComponent(room.room) + '&role=guest'}>Join P2</Link>
        </li>)}
      </ul>}
      {detailCoop ? guest ? <p>{canSignIn ? <><SignInLink /> to</> : 'A Commons account is required to'} host or join a WebRTC room.</p> :
        <button type="button" className="portal-host" disabled={launching} onClick={onHost}>Host Co-op</button>
        : coop && <p><Link to={gameLink(coop.id)}>Play {coop.title} ›</Link></p>}
      {joinGameId && (
        <form className="portal-coop-join" onSubmit={joinByCode}>
          <Input
            ref={codeInputRef}
            type="text"
            name="code"
            aria-label="Join by room code"
            placeholder="Room code"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={roomCode}
            disabled={launching}
            onChange={event => setRoomCode(event.target.value)}
          />
          <Button type="submit" variant="outline" size="sm" className="portal-coop-join-btn" disabled={launching}>
            Join
          </Button>
        </form>
      )}
    </div>
  </section>;
}

const SHORT_TITLES = {
  'boxhead-2play': ['2Play Rooms', '2P Co-op & Deathmatch'],
  'boxhead-zombie-wars': ['Zombie Wars', 'HD Mod · Turrets & Bosses'],
  'boxhead-more-rooms': ['More Rooms', 'Expanded 1P Arenas'],
  'boxhead-rooms': ['The Rooms', '2006 Classic'],
  'boxhead-halloween': ['Halloween', 'The Original'],
  'bejeweled-2': ['Bejeweled 2', 'Classic & Action'],
  'bejeweled-blitz': ['Blitz', 'Sixty-second rounds'],
  'bejeweled-twist': ['Twist', 'Rotate the gems'],
};

function SeriesPicker({title, games, currentId, onPlay, launching, ready}) {
  return <section className="portal-panel" aria-labelledby="portal-series">
    <h2 id="portal-series"><Gamepad2 />{title} Series</h2>
    <ul className="portal-series-grid">
      {games.map(entry => {
        const [shortTitle, tag] = SHORT_TITLES[entry.id] || [entry.title, 'Classic'];
        const active = entry.id === currentId;
        return <li key={entry.id}>
          <div className="portal-series-card" data-current={active || undefined}>
            <div>
              <strong>{shortTitle}</strong>
              <span>{tag}</span>
            </div>
            <div className="portal-series-actions">
              <button type="button" className="portal-series-play" aria-label={'Play ' + shortTitle} disabled={launching || !ready}
                onClick={() => onPlay(entry.id)}>
                <Play size={13} aria-hidden="true" />Play
              </button>
              {!active && <Link to={gameLink(entry.id)}>Details</Link>}
            </div>
          </div>
        </li>;
      })}
    </ul>
  </section>;
}

export default function ModeLobby({
  games, hub, detail, guest, photo, canSignIn, recentBest, history, boards,
  recipes, coopRooms, onPlayRecipe, onMode, onHost, launching, invite, guestSeat, children, ready = true,
}) {
  const modes = games.filter(game => MODES[game.id] && (!hub?.shell || game.shell));
  const extras = hub?.shell ? games.filter(game => !game.shell && MODES[game.id]) : [];
  const catalog = [
    ...(hub ? [hub] : []),
    ...games.filter(game => !(hub && MODES[game.id]) && !isXbox(game) && !isKids(game)),
    ...games.filter(game => isXbox(game)),
  ];
  const series = seriesOf(detail.id);
  const inSeries = series ? gamesIn(series, catalog) : [];
  const classic = isClassic(detail);
  const info = GAME_INFO[detail.id];
  const inRstris = hub && (detail === hub || MODES[detail.id]);
  const others = groupSeries(catalog.filter(game => game !== (inRstris ? hub : detail) && !inSeries.includes(game)));
  return <div className="arcade-portal">
    <ArcadeSubNav active="all" />
    <nav className="portal-crumb" aria-label="Breadcrumb">
      <LayoutGrid size={15} /><Link to="/arcade">All games</Link>
      {inRstris && detail !== hub && <><ChevronRight size={14} /><Link to={gameLink(hub.id)}>{hub.title}</Link></>}
      {inSeries.length > 1 && <><ChevronRight size={14} /><Link to={gameLink(series.id)}>{series.title}</Link></>}
      <ChevronRight size={14} /><Link to={gameLink(detail.id)} aria-current="page">{detail.title}</Link>
    </nav>
    <div className="portal-columns">
      <div className="portal-main">
        {guestSeat}
        <section className="portal-panel portal-detail" aria-labelledby="portal-title">
          <h2 id="portal-title"><Gamepad2 />{detail.title}</h2>
          <div className="portal-feature">
            <GameCover game={detail} />
            <div>
              <strong>{isXbox(detail) ? 'Xbox · ' + rendererOf(detail) : classic ? (detail.kind === 'web_bundle' ? info?.genre || 'Browser game' : detail.kind === 'wasm' ? 'Rust / WASM' : 'Classic Flash') : detail === hub ? (hub.shell ? 'Play from the hub' : 'Puzzle') : MODES[detail.id]?.[0]}
                {detail.coop && (isXbox(detail) ? ' · Multiplayer & Campaign' : ' · 2P WebRTC Co-op')}</strong>
              {info && <p className="portal-byline">{info.by} · {info.site}, {info.year}</p>}
              <p>{detail === hub && hub.shell ? 'Choose a mode in the game, check your stats or invite a friend. You can also start a mode below.' : info?.summary || detail.description || MODES[detail.id]?.[1]}</p>
              {detail.id === 'boxhead-2play' && <p>HD upscaled 4:3 cabinet with Solo WASD + Mouse Assist, 1P/2P couch gamepads, and 60 fps pacing. Switch to Classic 2P in the cabinet bar for shared keyboard or Death Match.</p>}
              {detail.id === 'boxhead-zombie-wars' && <p>AS3 HD &amp; performance mod: high-res baked arenas, cached kill-score HUD (zero explosion stutters), native auto-pause on tab switch, and WASD + Mouse Assist.</p>}
              {(detail !== hub || hub.shell) && <div className="portal-play">{children}</div>}
            </div>
          </div>
        </section>
        {inSeries.length > 1 && <SeriesPicker title={series.title} games={inSeries} currentId={detail.id} onPlay={onMode} launching={launching} ready={ready} />}
        {hub && detail === hub && <ModePicker modes={modes} extras={extras} onPlay={onMode} launching={launching} ready={ready} />}
        {!classic && (history || (guest && canSignIn && <section className="portal-panel">
          <h2><Trophy />Your runs</h2>
          <div className="portal-panel-body"><SignInLink /> to track your personal bests and recent runs.</div>
        </section>))}
        {boards}
        {others.length > 0 && <section className="portal-panel">
          <h2><LayoutGrid />More games</h2>
          <ul className="portal-related">{others.map(asListed).map(game => <li key={game.id}>
            <Link to={gameLink(game.id)}><GameCover game={game.cover || game} />{game.title}</Link>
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
                {guest ? canSignIn && <SignInLink /> : <>
                  <Link to="/arcade/profile">Arcade profile</Link>
                  {' · '}
                  <a href="/account">Your account</a>
                </>}</div>
            </div>
            <p>{guest ? 'Guest runs aren’t saved.' : 'Your runs and settings are saved.'}</p>
            {!guest && (inRstris || detail.id === 'sprint') && <p className="portal-best">
              <strong>Best recent Sprint</strong> {recentBest == null ? 'No 40-line finishes yet.' : <span>{(recentBest / 1000).toFixed(2)} s</span>}
            </p>}
          </div>
        </section>
        <KeyGuide game={detail} />
        <Rooms rooms={coopRooms} games={games} detail={detail} guest={guest} canSignIn={canSignIn} onHost={onHost} launching={launching} invite={invite} />
        {recipes.length > 0 && <RecipesShelf recipes={recipes} onPlayRecipe={onPlayRecipe} launching={launching} />}
      </aside>
    </div>
  </div>;
}
