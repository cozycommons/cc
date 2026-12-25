import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {Search, X} from 'lucide-react';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {SegmentedControl, SegmentedControlItem} from '@/components/ui/segmented-control';
import {registerPageAgent} from '@/components/ui/agent';
import ArcadeSubNav from './ArcadeSubNav';
import GameCover from './GameCover';
import HomeProfile from './HomeProfile';
import RecipesShelf from './RecipesShelf';
import {FILTERS, MW3_MAPS, findCard, gameLink, homeShelves, matchesSearch} from './games';
import {playedWhen, recentGames} from './recentGames';
import {SAVED_RANKS} from './savedRanks';
import './arcade-hub-polish.css';

const ROOM_REFRESH_MS = 20_000;
const ROOM_GAMES = [
  {id: 'bo1', path: 'bo1', name: 'Black Ops'},
  {id: 'mw2-maps', path: 'mw3', page: 'mw2', name: 'Modern Warfare 2'},
  {id: 'halo-ce', path: 'halo', name: 'Halo'},
  {id: 'openbf', path: 'openbf', name: 'Battlefront'},
];
const MAX_ROOMS = 3;
const MAX_CONTINUE = 2;

const CATEGORIES = [
  {id: 'all', label: 'All'},
  {id: 'shooters', label: 'Shooters'},
  {id: 'coop', label: 'Co-op'},
  {id: 'classic', label: 'Classic'},
  {id: 'recent', label: 'Recent'},
];

const SHOOTER_IDS = new Set([
  'bo1', 'mw2-maps', 'mw2', 'halo-ce', 'openbf', 'h1',
  'armor-mayhem', 'strike-force-heroes-2', 'boxhead',
]);
const COOP_IDS = new Set([
  'bo1', 'mw2-maps', 'halo-ce', 'openbf', 'h1',
  'minecraft-beta', 'boxhead', 'boxhead-2play', 'rstris',
]);

function isEditableElement(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
}

function matchesCategory(card, shelfId, category, recentIds) {
  if (category === 'all') return true;
  if (category === 'recent') {
    return recentIds.has(card.id) || Boolean(card.series?.some(entry => recentIds.has(entry.id)));
  }
  const text = `${card.tag || ''} ${card.line || ''} ${card.words || ''}`;
  if (category === 'shooters') {
    return SHOOTER_IDS.has(card.id) || /\b(?:fps|shooter|zombies|survival|action)\b/i.test(text);
  }
  if (category === 'coop') {
    return Boolean(card.game?.coop) || COOP_IDS.has(card.id) || shelfId === 'friends'
      || /\b(?:co-op|friends|2 player|multiplayer|zombies|versus)\b/i.test(text);
  }
  if (category === 'classic') {
    return shelfId === 'play'
      || card.game?.kind === 'flash'
      || card.game?.kind === 'wasm'
      || card.game?.group === 'Classic Games'
      || card.game?.group === 'Handheld Games';
  }
  return true;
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

function useLiveRooms(request, signedIn) {
  const [rooms, setRooms] = useState([]);
  useEffect(() => {
    if (!signedIn) {setRooms([]); return undefined;}
    let live = true;
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return;
      const lists = await Promise.all(ROOM_GAMES.map(game => request(`${game.path}/rooms`)
        .then(reply => (reply?.rooms || []).filter(room => !MW3_MAPS.has(room.settings?.map)).map(room => ({...room, game}))).catch(() => [])));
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
    to: `/arcade/${room.game.page || room.game.path}/${encodeURIComponent(room.code)}`,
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

function ContinueCard({card, at, rank, latest, ...launch}) {
  return <li className="home-continue-card">
    <GameCover game={card.game} priority />
    <div>
      <span className="arcade-hub-continue-head">
        <strong>{card.title}</strong>
        {latest && <Badge variant="accent">Last played</Badge>}
      </span>
      {rank && <>
        <span className="commons-tabular">Level {rank.level}{rank.left > 0 && ` · ${rank.left.toLocaleString('en-US')} XP to ${rank.level + 1}`}</span>
        <progress aria-label="Progress to the next level" max={1} value={rank.fraction} />
      </>}
      <span>{playedWhen(at)}</span>
    </div>
    <CardLink
      card={card.resume ? {...card, to: card.resume} : card}
      className={latest ? 'home-play' : 'home-play home-play--secondary'}
      label={`Continue ${card.title}`}
      {...launch}
    >
      Continue
    </CardLink>
  </li>;
}

export function HomeCard({card, priority, recentEntry, ...launch}) {
  return <li className="home-card" data-recent={recentEntry ? 'true' : undefined}>
    <GameCover game={card.game} priority={priority} />
    <strong><CardLink card={card} className="home-card-link" {...launch}>{card.title}</CardLink></strong>
    <span className="home-card-tags">
      <span className="portal-tag">{card.tag}</span>
      {recentEntry && <Badge variant="accent">Recent</Badge>}
    </span>
    <span className="home-card-line">{card.line}</span>
    <span className="home-card-foot">
      <span aria-hidden="true">{launch.opening === card.id ? 'Opening…' : card.action}</span>
      {card.about && <Link to={card.about} aria-label={`About ${card.title}`}>Details</Link>}
    </span>
  </li>;
}

export default function ArcadeHome({
  games, covers, hub, guest, ready = true, canSignIn, request, identity, recipes = [], coopRooms = [], onPlayRecipe, launching, guestSeat,
  externalServices = [], launchingExternal = '', onLaunchExternal, children,
}) {
  const [search, setSearch] = useSearchParams();
  const [text, setText] = useState('');
  const [recent] = useState(recentGames);
  const [ranks, setRanks] = useState({});
  const searchInputRef = useRef(null);
  const signedIn = ready && !guest;
  const rooms = useLiveRooms(request, signedIn);

  useEffect(() => registerPageAgent(), []);

  useEffect(() => {
    const onKeyDown = event => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableElement(event.target)) return;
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

  const recentById = useMemo(() => new Map(recent.map(entry => [entry.id, entry])), [recent]);
  const recentIds = useMemo(() => new Set(recent.map(entry => entry.id)), [recent]);

  const wanted = search.get('show');
  const filter = FILTERS.some(entry => entry.id === wanted) ? wanted : 'all';
  const wantedCategory = search.get('cat');
  const category = CATEGORIES.some(entry => entry.id === wantedCategory) ? wantedCategory : 'all';

  const shown = useMemo(() => shelves
    .filter(shelf => filter === 'all' || shelf.id === filter)
    .map(shelf => ({
      ...shelf,
      cards: shelf.cards.filter(card => matchesSearch(card, text) && matchesCategory(card, shelf.id, category, recentIds)),
    }))
    .filter(shelf => shelf.cards.length > 0), [shelves, filter, text, category, recentIds]);

  const totalShown = useMemo(() => shown.reduce((sum, shelf) => sum + shelf.cards.length, 0), [shown]);
  const resume = recent.map(entry => ({...entry, card: findCard(shelves, entry.id)})).filter(entry => entry.card).slice(0, MAX_CONTINUE);
  const hasFilters = filter !== 'all' || category !== 'all' || Boolean(text.trim());
  const browsing = !hasFilters;
  const launch = {opening: launchingExternal, onLaunchExternal};

  useEffect(() => {
    if (!signedIn) {setRanks({}); return undefined;}
    let live = true;
    for (const id of Object.keys(SAVED_RANKS)) {
      SAVED_RANKS[id](request).then(rank => {if (live && rank) setRanks(known => ({...known, [id]: rank}));}).catch(() => {});
    }
    return () => {live = false;};
  }, [request, signedIn]);

  const show = useCallback(next => {
    setSearch(previous => {
      const params = new URLSearchParams(previous);
      params.delete('cat');
      if (next === 'all') params.delete('show'); else params.set('show', next);
      return params;
    }, {replace: true});
  }, [setSearch]);

  const pickCategory = useCallback(next => {
    setSearch(previous => {
      const params = new URLSearchParams(previous);
      params.delete('show');
      if (next === 'all') params.delete('cat'); else params.set('cat', next);
      return params;
    }, {replace: true});
  }, [setSearch]);

  const resetFilters = useCallback(() => {
    setText('');
    setSearch(previous => {
      const params = new URLSearchParams(previous);
      params.delete('show');
      params.delete('cat');
      return params;
    }, {replace: true});
  }, [setSearch]);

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
    const keys = ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'];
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
    else if (event.key === 'ArrowDown') nextIndex = Math.min(links.length - 1, index + cols);
    else if (event.key === 'ArrowUp') nextIndex = Math.max(0, index - cols);
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = links.length - 1;
    if (nextIndex !== index) {
      event.preventDefault();
      links[nextIndex].focus();
    }
  }, []);

  const emptyMessage = text.trim()
    ? `No games match “${text.trim()}”.`
    : category === 'recent'
      ? 'No recent games yet.'
      : 'No games match these filters.';

  return <div className="arcade-portal">
    <ArcadeSubNav active="all" />
    <div className="home commons-theme arcade-hub-surface" data-theme="light">
      {guestSeat}
      {games.length === 0 && <div className="portal-panel portal-panel-body">{children}</div>}
      {browsing && !guestSeat && canSignIn && (guest || signedIn || identity) && <HomeProfile key={identity?.user_id} request={request} signedIn={!guest} identity={identity} ranks={ranks} />}
      {resume.length > 0 && browsing && <section aria-labelledby="home-continue">
        <h2 id="home-continue">Continue playing</h2>
        <ul className="home-continue">
          {resume.map((entry, index) => <ContinueCard key={entry.id} card={entry.card} at={entry.at} latest={index === 0} rank={signedIn ? ranks[entry.card.bundle || entry.id] : null} {...launch} />)}
        </ul>
      </section>}
      <LiveRooms rooms={rooms} coopRooms={coopRooms} games={games} />
      <div className="arcade-hub-toolbar">
        <div className="home-find">
          <div className="arcade-hub-search-wrap">
            <Search size={16} className="arcade-hub-search-icon" aria-hidden="true" />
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
            {text ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="arcade-hub-clear-btn"
                aria-label="Clear search"
                onClick={() => {setText(''); searchInputRef.current?.focus();}}
              >
                <X size={15} aria-hidden="true" />
              </Button>
            ) : (
              <kbd className="arcade-hub-kbd" aria-hidden="true">/</kbd>
            )}
          </div>
          <SegmentedControl className="home-filters" aria-label="Show" value={filter} onValueChange={next => {if (next) show(next);}}>
            {FILTERS.filter(entry => entry.id === 'all' || shelves.some(shelf => shelf.id === entry.id))
              .map(entry => <SegmentedControlItem key={entry.id} value={entry.id}>{entry.label}</SegmentedControlItem>)}
          </SegmentedControl>
        </div>
        <div className="arcade-hub-categories" role="group" aria-label="Filter by category">
          {CATEGORIES.map(entry => (
            <Button
              key={entry.id}
              type="button"
              variant="outline"
              size="sm"
              className="arcade-hub-pill"
              aria-pressed={category === entry.id}
              onClick={() => pickCategory(entry.id)}
            >
              {entry.label}
            </Button>
          ))}
          {hasFilters && shown.length > 0 && (
            <span className="arcade-hub-result-meta" role="status">
              {totalShown} {totalShown === 1 ? 'game' : 'games'}
            </span>
          )}
        </div>
      </div>
      {shown.map((shelf, index) => <section key={shelf.id} aria-labelledby={`home-${shelf.id}`}>
        <h2 id={`home-${shelf.id}`}>{shelf.title}</h2>
        <p className="home-note">{shelf.note}{shelf.id === 'pc' && <> <Link to="/arcade/launcher">Set up Cozy Launcher</Link></>}</p>
        <ul className="home-grid" data-cols={4} onKeyDown={onGridKeyDown}>
          {shelf.cards.map((card, place) => {
            const recentEntry = recentById.get(card.id) || card.series?.map(entry => recentById.get(entry.id)).find(Boolean) || null;
            return <HomeCard key={card.id} card={card} priority={index === 0 && place < 4} recentEntry={recentEntry} {...launch} />;
          })}
        </ul>
      </section>)}
      {shown.length === 0 && <div className="arcade-hub-empty">
        <p role="status">{emptyMessage}</p>
        <Button type="button" variant="outline" size="sm" className="arcade-hub-reset-btn" onClick={resetFilters}>Reset filters</Button>
      </div>}
      {recipes.length > 0 && filter === 'all' && category === 'all' && <RecipesShelf recipes={recipes} onPlayRecipe={onPlayRecipe} launching={launching} />}
    </div>
  </div>;
}
