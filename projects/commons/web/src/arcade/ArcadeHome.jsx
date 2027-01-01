import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {ArcadeLink as Link} from './PackagePreview.jsx';
import {Search, X} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {SegmentedControl, SegmentedControlItem} from '@/components/ui/segmented-control';
import ArcadeSubNav from './ArcadeSubNav';
import GameCover from './GameCover';
import HomeProfile from './HomeProfile';
import RecipesShelf from './RecipesShelf';
import {FILTERS, MW3_MAPS, findCard, gameLink, homeShelves, matchesSearch} from './games';
import {playedWhen, recentGames} from './recentGames';
import {SAVED_RANKS} from './savedRanks';
import {useCouchGamepads} from './useCouchGamepads.js';

const ROOM_REFRESH_MS = 20_000;
const ROOM_GAMES = [
  {id: 'bo1', path: 'bo1', name: 'Black Ops'},
  {id: 'mw2-maps', path: 'mw2', name: 'Modern Warfare 2'},
  {id: 'halo-ce', path: 'halo', name: 'Halo'},
  {id: 'openbf', path: 'openbf', name: 'Battlefront'},
];
const MAX_ROOMS = 3;
const MAX_CONTINUE = 2;

function isEditableElement(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable)) return true;
  const role = String(target.getAttribute?.('role') || '').toLowerCase();
  return role === 'textbox' || role === 'combobox' || role === 'searchbox';
}

function hasOpenOverlay(target) {
  if (target?.closest?.('.arcade-drawer, [role="dialog"], [role="menu"]')) return true;
  return Boolean(document.querySelector('.arcade-drawer, [role="dialog"], [role="menu"]'));
}

function gridColumnCount(list, items) {
  if (!items.length) return 1;
  const firstRect = items[0].getBoundingClientRect();
  if (firstRect.width === 0 && firstRect.height === 0) return Number(list.dataset.cols) || 4;
  let count = 0;
  for (const item of items) {
    if (Math.abs(item.getBoundingClientRect().top - firstRect.top) < 8) count += 1;
    else break;
  }
  return Math.max(1, count);
}

function useLiveRooms(request, signedIn, initialCoopRooms) {
  const [rooms, setRooms] = useState([]);
  const [liveCoopRooms, setLiveCoopRooms] = useState(null);
  useEffect(() => {
    if (!signedIn) {setRooms([]); setLiveCoopRooms(null); return undefined;}
    let live = true;
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return;
      const [lists, coopReply] = await Promise.all([
        Promise.all(ROOM_GAMES.map(game => request(`${game.path}/rooms`)
          .then(reply => (reply?.rooms || [])
            .filter(room => game.path !== 'mw3' || !MW3_MAPS.has(room.settings?.map))
            .map(room => ({...room, game}))).catch(() => []))),
        request('coop/rooms')
          .then(reply => (Array.isArray(reply?.rooms) ? reply.rooms : null))
          .catch(() => null),
      ]);
      if (!live) return;
      setRooms(lists.flat());
      if (coopReply !== null) setLiveCoopRooms(coopReply);
    };
    refresh();
    const timer = setInterval(refresh, ROOM_REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {live = false; clearInterval(timer); document.removeEventListener('visibilitychange', refresh);};
  }, [request, signedIn]);
  return {rooms, coopRooms: liveCoopRooms ?? initialCoopRooms};
}

// Battlefront's rooms for its story and conquest keep a map they do not play.
const KIND_LABELS = { story: 'Story', galactic: 'Galactic Conquest' };

function roomLine(room) {
  const mine = room.is_host;
  const host = room.members?.find(member => member.is_host)?.name || 'Someone';
  const players = room.max_players ? `${room.member_count} of ${room.max_players} players` : `${room.member_count} ${room.member_count === 1 ? 'player' : 'players'}`;
  return {
    key: `${room.game.id}-${room.code}`,
    title: mine ? `Your ${room.game.name} room` : `${host} is playing ${room.game.name}`,
    note: [KIND_LABELS[room.settings?.kind] || room.settings?.map_label, players].filter(Boolean).join(', '),
    to: `/arcade/${room.game.page || room.game.path}/${encodeURIComponent(room.code)}`,
    action: mine ? 'Open' : 'Join',
  };
}

function LiveRooms({rooms, coopRooms, games}) {
  const [expanded, setExpanded] = useState(false);
  const allLines = [
    ...rooms.filter(room => room.is_host || !room.max_players || room.member_count < room.max_players).map(roomLine),
    ...coopRooms.map(room => ({
      key: room.room,
      title: `${room.host_name} wants a second player`,
      note: games.find(game => game.id === room.game_id)?.title || room.game_id,
      to: `${gameLink(room.game_id)}&coop=${encodeURIComponent(room.room)}&role=guest`,
      action: 'Join',
    })),
  ];
  if (!allLines.length) return null;
  const hasMore = allLines.length > MAX_ROOMS;
  const lines = expanded || !hasMore ? allLines : allLines.slice(0, MAX_ROOMS);
  return <div className="home-rooms-wrap">
    <ul className="home-rooms" aria-label="Open rooms">
      {lines.map(line => <li key={line.key}>
        <span><strong>{line.title}</strong> <small>{line.note}</small></span>
        <Link to={line.to}>{line.action}</Link>
      </li>)}
    </ul>
    {hasMore && (
      <div className="home-rooms-more">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="home-rooms-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          {expanded ? 'Show fewer' : `Show all ${allLines.length} rooms`}
        </Button>
      </div>
    )}
  </div>;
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
    <CardLink card={card.resume ? {...card, to: card.resume} : card} className="home-play" label={`Continue ${card.title}`} {...launch}>Continue</CardLink>
  </li>;
}

export function HomeCard({card, priority, brief, ...launch}) {
  return <li className="home-card">
    <GameCover game={card.game} priority={priority} />
    <strong><CardLink card={card} className="home-card-link" {...launch}>{card.title}</CardLink></strong>
    <span className="portal-tag">{card.tag}</span>
    {!brief && <span className="home-card-line">{card.line}</span>}
    <span className="home-card-foot">
      <span aria-hidden="true" data-opening={launch.opening === card.id || undefined}>{launch.opening === card.id ? 'Opening…' : card.action}</span>
      {card.about && <Link to={card.about} aria-label={`About ${card.title}`}>Details</Link>}
    </span>
  </li>;
}

export default function ArcadeHome({
  games, covers, hub, guest, ready = true, canSignIn, request, identity, recipes = [], coopRooms = [], onPlayRecipe, launching, guestSeat,
  externalServices = [], launchingExternal = '', onLaunchExternal, couchNavDisabled = false, children,
}) {
  const [search, setSearch] = useSearchParams();
  const [text, setText] = useState('');
  const [recent] = useState(recentGames);
  const [ranks, setRanks] = useState({});
  const rootRef = useRef(null);
  const searchInputRef = useRef(null);
  const signedIn = ready && !guest;
  const {rooms, coopRooms: liveCoopRooms} = useLiveRooms(request, signedIn, coopRooms);

  useEffect(() => {
    const onKeyDown = event => {
      if (event.defaultPrevented) return;
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableElement(event.target) || hasOpenOverlay(event.target)) return;
      if (!searchInputRef.current) return;
      event.preventDefault();
      searchInputRef.current.focus();
      searchInputRef.current.select?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const shelves = useMemo(() => homeShelves({
    games, covers, hub, showAll: Boolean(canSignIn && (guest || !ready)), services: externalServices,
  }), [games, covers, hub, canSignIn, guest, ready, externalServices]);
  const wanted = search.get('show');
  const filter = FILTERS.some(entry => entry.id === wanted) ? wanted : 'all';
  const shown = shelves.filter(shelf => filter === 'all' || shelf.id === filter)
    .map(shelf => ({...shelf, cards: shelf.cards.filter(card => matchesSearch(card, text))}))
    .filter(shelf => shelf.cards.length > 0);
  const resume = recent.map(entry => ({...entry, card: findCard(shelves, entry.id)})).filter(entry => entry.card).slice(0, MAX_CONTINUE);
  const browsing = filter === 'all' && !text.trim();
  const launch = {opening: launchingExternal, onLaunchExternal};

  useEffect(() => {
    if (!signedIn) {setRanks({}); return undefined;}
    let live = true;
    for (const id of Object.keys(SAVED_RANKS)) {
      SAVED_RANKS[id](request).then(rank => {if (live && rank) setRanks(known => ({...known, [id]: rank}));}).catch(() => {});
    }
    return () => {live = false;};
  }, [request, signedIn]);

  function show(next) {
    setSearch(previous => {
      const params = new URLSearchParams(previous);
      if (next === 'all') params.delete('show'); else params.set('show', next);
      return params;
    }, {replace: true});
  }

  const {count: padCount, anyConnected: padsConnected} = useCouchGamepads({
    active: !couchNavDisabled,
    rootRef,
    onBack: () => {
      if (text) setText('');
      else if (filter !== 'all') show('all');
    },
  });

  const onSearchKeyDown = useCallback(event => {
    if (event.key !== 'Escape') return;
    if (text) {
      event.preventDefault();
      setText('');
    } else {
      event.currentTarget.blur();
    }
  }, [text]);

  const onGridKeyDown = useCallback(event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const keys = ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'];
    if (!keys.includes(event.key)) return;
    if (!event.target?.matches?.('.home-card-link')) return;
    const list = event.currentTarget;
    const links = [...list.querySelectorAll('.home-card-link')];
    const index = links.indexOf(event.target);
    if (index < 0) return;
    const cols = gridColumnCount(list, links);
    let nextIndex = index;
    if (event.key === 'ArrowRight') nextIndex = Math.min(links.length - 1, index + 1);
    else if (event.key === 'ArrowLeft') nextIndex = Math.max(0, index - 1);
    else if (event.key === 'ArrowDown' && index + cols < links.length) nextIndex = index + cols;
    else if (event.key === 'ArrowUp' && index - cols >= 0) nextIndex = index - cols;
    if (nextIndex !== index) {
      event.preventDefault();
      links[nextIndex].focus();
    }
  }, []);

  return <div className="arcade-portal" ref={rootRef}>
    <ArcadeSubNav active="all" />
    <div className="home">
      {guestSeat}
      {games.length === 0 && <div className="portal-panel portal-panel-body">{children}</div>}
      {browsing && !guestSeat && canSignIn && (guest || signedIn || identity) && <HomeProfile key={identity?.user_id} request={request} signedIn={!guest} identity={identity} ranks={ranks} />}
      {resume.length > 0 && browsing && <section aria-labelledby="home-continue">
        <h2 id="home-continue">Continue playing</h2>
        <ul className="home-continue">
          {resume.map(entry => <ContinueCard key={entry.id} card={entry.card} at={entry.at} rank={signedIn ? ranks[entry.card.bundle || entry.id] : null} {...launch} />)}
        </ul>
      </section>}
      <LiveRooms rooms={rooms} coopRooms={liveCoopRooms} games={games} />
      <div className="home-find">
        <div className="home-search-wrap">
          <Search size={15} className="home-search-icon" aria-hidden="true" />
          <Input
            ref={searchInputRef}
            type="search"
            className="home-search"
            aria-label="Search games"
            placeholder="Search games"
            value={text}
            onChange={event => setText(event.target.value)}
            onKeyDown={onSearchKeyDown}
          />
          {text && (
            <button
              type="button"
              className="home-search-clear"
              aria-label="Clear search"
              onClick={() => {setText(''); searchInputRef.current?.focus();}}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
        <SegmentedControl className="home-filters" aria-label="Show" value={filter} onValueChange={next => {if (next) show(next);}}>
          {FILTERS.filter(entry => entry.id === 'all' || shelves.some(shelf => shelf.id === entry.id))
            .map(entry => <SegmentedControlItem key={entry.id} value={entry.id}>{entry.label}</SegmentedControlItem>)}
        </SegmentedControl>
        {padsConnected && (
          <span className="arcade-pad-pill" role="status">
            {padCount === 1 ? '1 controller ready' : `${padCount} controllers ready`}
          </span>
        )}
      </div>
      {shown.map((shelf, index) => <section key={shelf.id} aria-labelledby={`home-${shelf.id}`}>
        <h2 id={`home-${shelf.id}`}>{shelf.title}</h2>
        {shelf.note && <p className="home-note">{shelf.note}{shelf.id === 'pc' && <> <Link to="/arcade/launcher">Set up Cozy Launcher</Link></>}</p>}
        <ul className="home-grid" data-cols={4} onKeyDown={onGridKeyDown}>
          {shelf.cards.map((card, place) => <HomeCard key={card.id} brief card={card} priority={index === 0 && place < 4} {...launch} />)}
        </ul>
      </section>)}
      {shown.length === 0 && <p role="status">No games match “{text.trim()}”.</p>}
      {recipes.length > 0 && filter === 'all' && <RecipesShelf recipes={recipes} onPlayRecipe={onPlayRecipe} launching={launching} />}
    </div>
  </div>;
}
