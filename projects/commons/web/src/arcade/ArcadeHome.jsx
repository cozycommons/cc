import React, {useEffect, useMemo, useState} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {Input} from '@/components/ui/input';
import {SegmentedControl, SegmentedControlItem} from '@/components/ui/segmented-control';
import ArcadeSubNav from './ArcadeSubNav';
import GameCover from './GameCover';
import RecipesShelf from './RecipesShelf';
import {SignInLink} from './ArcadeSignIn.jsx';
import {FILTERS, findCard, gameLink, homeShelves, matchesSearch} from './games';
import {playedWhen, recentGames} from './recentGames';

const ROOM_REFRESH_MS = 20_000;
const ROOM_GAMES = [
  {id: 'bo1', path: 'bo1', name: 'Black Ops'},
  {id: 'mw2', path: 'mw3', name: 'Modern Warfare 3'},
  {id: 'halo-ce', path: 'halo', name: 'Halo'},
  {id: 'openbf', path: 'openbf', name: 'Battlefront'},
];
const MAX_ROOMS = 3;
const MAX_CONTINUE = 2;

const RANKS = {
  bo1: async request => {
    const [{rankOf, readProgress}, saved] = await Promise.all([import('../../../backend/arcade/bo1_web/progress.mjs'), request('web-profiles/bo1')]);
    const bytes = readProgress(saved.files || {});
    return bytes && rankOf(bytes);
  },
  mw2: async request => {
    const [{progressFor, readProfile}, saved] = await Promise.all([import('./mw3Progress.js'), request('web-profiles/mw2')]);
    const profile = readProfile(saved.files || {});
    return profile && progressFor(profile);
  },
};

function useLiveRooms(request, signedIn) {
  const [rooms, setRooms] = useState([]);
  useEffect(() => {
    if (!signedIn) {setRooms([]); return undefined;}
    let live = true;
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return;
      const lists = await Promise.all(ROOM_GAMES.map(game => request(`${game.path}/rooms`)
        .then(reply => (reply?.rooms || []).map(room => ({...room, game}))).catch(() => [])));
      if (live) setRooms(lists.flat());
    };
    refresh();
    const timer = setInterval(refresh, ROOM_REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {live = false; clearInterval(timer); document.removeEventListener('visibilitychange', refresh);};
  }, [request, signedIn]);
  return rooms;
}

function roomLine(room) {
  const mine = room.is_host;
  const host = room.members?.find(member => member.is_host)?.name || 'Someone';
  const players = room.max_players ? `${room.member_count} of ${room.max_players} players` : `${room.member_count} ${room.member_count === 1 ? 'player' : 'players'}`;
  return {
    key: `${room.game.id}-${room.code}`,
    title: mine ? `Your ${room.game.name} room is open.` : `${host} is in a ${room.game.name} room.`,
    note: [room.settings?.map_label, players].filter(Boolean).join(', '),
    to: `/arcade/${room.game.path}/${encodeURIComponent(room.code)}`,
    action: mine ? 'Open' : 'Join',
  };
}

function LiveRooms({rooms, coopRooms, games}) {
  const lines = [
    ...rooms.filter(room => room.is_host || !room.max_players || room.member_count < room.max_players).map(roomLine),
    ...coopRooms.map(room => ({
      key: room.room,
      title: `${room.host_name} wants a second player.`,
      note: games.find(game => game.id === room.game_id)?.title || room.game_id,
      to: `${gameLink(room.game_id)}&coop=${encodeURIComponent(room.room)}&role=guest`,
      action: 'Join',
    })),
  ].slice(0, MAX_ROOMS);
  if (!lines.length) return null;
  return <ul className="home-rooms" aria-label="Open rooms">
    {lines.map(line => <li key={line.key}>
      <span><strong>{line.title}</strong> {line.note}</span>
      <Link to={line.to}>{line.action}</Link>
    </li>)}
  </ul>;
}

function CardLink({card, className, children, label, opening, onLaunchExternal}) {
  if (card.external) return <button type="button" className={className} aria-label={label} disabled={Boolean(opening)} onClick={() => onLaunchExternal?.(card.id)}>{children}</button>;
  return <Link className={className} aria-label={label} to={card.to} state={card.autoplay ? {play: true} : undefined}>{children}</Link>;
}

function ContinueCard({card, at, rank, ...launch}) {
  return <li className="home-continue-card">
    <GameCover game={card.game} priority />
    <div>
      <strong>{card.title}</strong>
      {rank && <>
        <span>Level {rank.level}{rank.left > 0 && ` · ${rank.left.toLocaleString('en-US')} XP to ${rank.level + 1}`}</span>
        <progress aria-label="Progress to the next level" max={1} value={rank.fraction} />
      </>}
      <span>{playedWhen(at)}</span>
    </div>
    <CardLink card={card} className="home-play" label={`Continue ${card.title}`} {...launch}>{card.action}</CardLink>
  </li>;
}

function HomeCard({card, priority, ...launch}) {
  return <li className="home-card">
    <GameCover game={card.game} priority={priority} />
    <strong><CardLink card={card} className="home-card-link" {...launch}>{card.title}</CardLink></strong>
    <span className="portal-tag">{card.tag}</span>
    <span className="home-card-line">{card.line}</span>
    <span className="home-card-foot">
      <span aria-hidden="true">{launch.opening === card.id ? 'Opening…' : card.action}</span>
      {card.about && <Link to={card.about} aria-label={`About ${card.title}`}>Details</Link>}
    </span>
  </li>;
}

export default function ArcadeHome({
  games, covers, hub, guest, ready = true, canSignIn, request, recipes = [], coopRooms = [], onPlayRecipe, launching, guestSeat,
  externalServices = [], launchingExternal = '', onLaunchExternal, children,
}) {
  const [search, setSearch] = useSearchParams();
  const [text, setText] = useState('');
  const [recent] = useState(recentGames);
  const [ranks, setRanks] = useState({});
  const signedIn = ready && !guest;
  const rooms = useLiveRooms(request, signedIn);
  const shelves = useMemo(() => homeShelves({
    games, covers, hub, showAll: Boolean(canSignIn && (guest || !ready)), services: externalServices,
  }), [games, covers, hub, canSignIn, guest, ready, externalServices]);
  const wanted = search.get('show');
  const filter = FILTERS.some(entry => entry.id === wanted) ? wanted : 'all';
  const shown = shelves.filter(shelf => filter === 'all' || shelf.id === filter)
    .map(shelf => ({...shelf, cards: shelf.cards.filter(card => matchesSearch(card, text))}))
    .filter(shelf => shelf.cards.length > 0);
  const resume = recent.map(entry => ({...entry, card: findCard(shelves, entry.id)})).filter(entry => entry.card).slice(0, MAX_CONTINUE);
  const ranked = resume.map(entry => entry.id).filter(id => RANKS[id]).join();
  const launch = {opening: launchingExternal, onLaunchExternal};

  useEffect(() => {
    if (!signedIn || !ranked) return undefined;
    let live = true;
    for (const id of ranked.split(',')) {
      RANKS[id](request).then(rank => {if (live && rank) setRanks(known => ({...known, [id]: rank}));}).catch(() => {});
    }
    return () => {live = false;};
  }, [request, signedIn, ranked]);

  function show(next) {
    setSearch(previous => {
      const params = new URLSearchParams(previous);
      if (next === 'all') params.delete('show'); else params.set('show', next);
      return params;
    }, {replace: true});
  }

  return <div className="arcade-portal">
    <ArcadeSubNav active="all" />
    <div className="home">
      {guestSeat}
      {games.length === 0 && <div className="portal-panel portal-panel-body">{children}</div>}
      {resume.length > 0 && filter === 'all' && !text.trim() && <section aria-labelledby="home-continue">
        <h2 id="home-continue">Continue playing</h2>
        <ul className="home-continue">
          {resume.map(entry => <ContinueCard key={entry.id} card={entry.card} at={entry.at} rank={signedIn ? ranks[entry.id] : null} {...launch} />)}
        </ul>
      </section>}
      <LiveRooms rooms={rooms} coopRooms={coopRooms} games={games} />
      {guest && canSignIn && !guestSeat && <p className="home-guest"><SignInLink /> to keep your progress and play with friends.</p>}
      <div className="home-find">
        <Input type="search" className="home-search" aria-label="Search games" placeholder="Search games" value={text} onChange={event => setText(event.target.value)} />
        <SegmentedControl className="home-filters" aria-label="Show" value={filter} onValueChange={next => {if (next) show(next);}}>
          {FILTERS.filter(entry => entry.id === 'all' || shelves.some(shelf => shelf.id === entry.id))
            .map(entry => <SegmentedControlItem key={entry.id} value={entry.id}>{entry.label}</SegmentedControlItem>)}
        </SegmentedControl>
      </div>
      {shown.map((shelf, index) => <section key={shelf.id} aria-labelledby={`home-${shelf.id}`}>
        <h2 id={`home-${shelf.id}`}>{shelf.title}</h2>
        <p className="home-note">{shelf.note}{shelf.id === 'pc' && <> <Link to="/arcade/launcher">Set up Cozy Launcher</Link></>}</p>
        <ul className="home-grid">
          {shelf.cards.map((card, place) => <HomeCard key={card.id} card={card} priority={index === 0 && place < 4} {...launch} />)}
        </ul>
      </section>)}
      {shown.length === 0 && <p role="status">No games match “{text.trim()}”.</p>}
      {recipes.length > 0 && filter === 'all' && <RecipesShelf recipes={recipes} onPlayRecipe={onPlayRecipe} launching={launching} />}
    </div>
  </div>;
}
