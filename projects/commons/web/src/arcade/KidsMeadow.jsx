import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {BalloonArt, CarArt, CloudArt, DuckArt, EngineArt, FlowerArt, FrogArt, PLACES, POKEMON, SunMoonArt, TabArt} from './kidsArt.jsx';
import {KIDS_SOUNDS, playNote, setKidsMuted, unlockKidsSound} from './kidsSounds.js';
import {playerAssetUrl} from './playerOrigin';
import './kids-meadow.css';

const FLOWERS = ['#EE6C5E', '#F5A83F', '#F7D154', '#B78BD8', '#6FA8E8', '#F292B4'];
const TAB_KEY = 'arcade.kids.tab.v1';
const TABS = {
  animals: {label: 'Animals', ids: ['animal-band', 'animal-walk', 'bear-house', 'dino-eggs', 'duckling-dash', 'fluff-salon', 'snow-friends']},
  rides: {label: 'Rides', ids: ['fire-truck', 'choo-choo', 'big-dig', 'bus-ride', 'rocket-ride', 'hill-bike', 'river-ferry']},
  food: {label: 'Food', ids: ['pizza-oven', 'cake-party', 'squish-slice', 'orchard-drop', 'gobble-town', 'giant-garden']},
  splash: {label: 'Splash', ids: ['splash-pond', 'bubble-meadow', 'car-wash', 'fish-stack', 'wash-day', 'brush-brush', 'pebble-swap']},
  toys: {label: 'Toys', ids: []},
};
const ONE_TRAIN = 7;
const FROG_SPOTS = [0, 1, 2];
const MAX_SPRINKLES = 18;
const JUMP = [
  {transform: 'none'},
  {transform: 'scale(1.1,.86)', offset: 0.18},
  {transform: 'translateY(-26%) scale(.94,1.08)', offset: 0.48},
  {transform: 'scale(1.08,.9)', offset: 0.78},
  {transform: 'none'},
];
const WIGGLE = [0, -7, 6, -4, 3, 0].map((turn) => ({transform: `rotate(${turn}deg)`}));

const LOOP = [
  {transform: 'none', easing: 'ease-in'},
  {transform: 'translateX(-105%)', offset: 0.45},
  {transform: 'translateX(105%)', offset: 0.451, easing: 'ease-out'},
  {transform: 'none'},
];

function isNightNow() {
  const hour = new Date().getHours();
  return hour >= 19 || hour < 6;
}

function move(element, frames, duration = 520) {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  element?.animate?.(frames, {duration, easing: 'ease-out'});
}

function Toy({className, label, onPoke, children, ...rest}) {
  return (
    <button
      type="button"
      className={`km-toy ${className}`}
      aria-label={label}
      onPointerDown={(event) => { event.stopPropagation(); onPoke(event.currentTarget); }}
      onClick={(event) => { if (event.detail === 0) onPoke(event.currentTarget); }}
      {...rest}
    >
      {children}
    </button>
  );
}

function GameButton({className, game, opening, busy, onPlay, children}) {
  return (
    <button
      type="button"
      className={`${className}${opening ? ' is-opening' : ''}`}
      aria-label={`Play ${game.title}`}
      aria-disabled={busy}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => onPlay(game)}
    >
      {children}
      <span className="km-sign">{game.title}</span>
    </button>
  );
}

function PlaceButton({place, game, opening, busy, onPlay}) {
  const {Art, spot, sound, toy} = place;
  const art = <svg className="km-svg" viewBox="0 0 300 260" aria-hidden="true"><Art /></svg>;
  if (!game) {
    return (
      <Toy className={`km-place km-spot-${spot}`} label={toy} onPoke={(element) => { KIDS_SOUNDS[sound](); move(element, WIGGLE); }}>
        {art}
      </Toy>
    );
  }
  return (
    <GameButton
      className={`km-place km-spot-${spot}`}
      game={game}
      opening={opening}
      busy={busy}
      onPlay={() => onPlay(game, sound)}
    >
      {art}
    </GameButton>
  );
}

function savedTab() {
  try { return localStorage.getItem(TAB_KEY); } catch { return null; }
}

function sortIntoTabs(cars) {
  if (cars.length <= ONE_TRAIN) return [];
  const tabs = Object.entries(TABS).map(([id, {label, ids}]) => ({id, label, cars: ids.map((key) => cars.find((car) => car.key === key)).filter(Boolean)}));
  const placed = new Set(tabs.flatMap((tab) => tab.cars));
  tabs.at(-1).cars = cars.filter((car) => !placed.has(car));
  return tabs.filter((tab) => tab.cars.length);
}

function Train({cars, openingId, busy, onPlay, onOpenFridge}) {
  const toot = (element) => {
    KIDS_SOUNDS.toot();
    move(element, JUMP);
    move(element.closest('ul'), LOOP, 3600);
  };

  return (
    <div className="km-track" onPointerDown={(event) => { if (event.target.closest('.km-car')) event.stopPropagation(); }}>
      <ul className="km-train" aria-label="Game train">
        <li className="km-engine">
          <button type="button" className="km-car" aria-label="Toot the train" onClick={(event) => toot(event.currentTarget)}><EngineArt /></button>
        </li>
        {cars.map((car, index) => (
          <li key={car.key}>
            {car.game ? (
              <GameButton className="km-car" game={car.game} opening={openingId === car.game.id} busy={busy} onPlay={(game) => onPlay(game, 'toot')}>
                <CarArt id={car.game.id} index={index} thumb={playerAssetUrl(car.game.thumb_url)} />
              </GameButton>
            ) : (
              <button type="button" className="km-car" aria-label={car.item.label} onClick={() => onOpenFridge(car.item)}>
                <CarArt index={index} /><span className="km-sign">{car.item.label}</span>
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function KidsMeadow({games, fridgeItems, ready, guest, muted, openingId, onPlay, onOpenFridge}) {
  const [night, setNight] = useState(isNightNow);
  const [weather, setWeather] = useState('clear');
  const [frogSpot, setFrogSpot] = useState(0);
  const [sprinkles, setSprinkles] = useState([]);
  const nextId = useRef(0);
  const trail = useRef(null);
  const weatherTimer = useRef(0);

  useEffect(() => { setKidsMuted(muted); }, [muted]);
  useEffect(() => () => clearTimeout(weatherTimer.current), []);

  const byId = useMemo(() => new Map(games.map((game) => [game.id, game])), [games]);
  const showToys = ready && guest && games.length === 0;
  const places = Object.entries(PLACES).filter(([id]) => ready && (showToys || byId.has(id)));
  const pokemon = byId.get(POKEMON);
  const cars = useMemo(() => [
    ...games.filter((game) => !PLACES[game.id] && game.id !== POKEMON).map((game) => ({key: game.id, game})),
    ...fridgeItems.map((item) => ({key: item.library_id, item})),
  ], [games, fridgeItems]);
  const tabs = useMemo(() => sortIntoTabs(cars), [cars]);
  const [tabId, setTabId] = useState(savedTab);
  const tab = tabs.find(({id}) => id === tabId) || tabs[0];
  const longest = Math.max(3, ...(tabs.length ? tabs.map((each) => each.cars.length) : [cars.length]));

  useEffect(() => {
    for (const {game} of cars) if (game?.thumb_url) new Image().src = playerAssetUrl(game.thumb_url);
  }, [cars]);

  const openTab = (id, element) => {
    KIDS_SOUNDS.pop();
    move(element.firstElementChild, JUMP);
    setTabId(id);
    try { localStorage.setItem(TAB_KEY, id); } catch { /* Private browsing: the tab is only remembered while the page is open. */ }
  };

  const play = useCallback((game, sound) => {
    if (openingId) return;
    KIDS_SOUNDS[sound]();
    KIDS_SOUNDS.open();
    onPlay(game);
  }, [onPlay, openingId]);

  const sprinkle = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - box.left;
    const y = event.clientY - box.top;
    const id = nextId.current++;
    const kind = y > box.height * 0.48 ? 'flower' : night ? 'star' : 'bubble';
    if (kind === 'flower') playNote(Math.floor(x / box.width * 7));
    else KIDS_SOUNDS.pop();
    setSprinkles((now) => [...now.slice(1 - MAX_SPRINKLES), {id, x, y, kind, fill: FLOWERS[id % FLOWERS.length]}]);
    trail.current = {pointer: event.pointerId, x, y};
  };

  const drag = (event) => {
    const last = trail.current;
    if (!last || last.pointer !== event.pointerId) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (Math.hypot(event.clientX - box.left - last.x, event.clientY - box.top - last.y) > 72) sprinkle(event);
  };

  const stopDrag = (event) => {
    unlockKidsSound();
    if (trail.current?.pointer === event.pointerId) trail.current = null;
  };

  const rain = (element) => {
    move(element, JUMP);
    if (weather === 'rain') return;
    KIDS_SOUNDS.rain();
    setWeather('rain');
    clearTimeout(weatherTimer.current);
    weatherTimer.current = setTimeout(() => {
      KIDS_SOUNDS.rainbow();
      setWeather('rainbow');
      weatherTimer.current = setTimeout(() => setWeather('clear'), 8000);
    }, 2600);
  };

  return (
    <div
      className={`km ${night ? 'is-night' : 'is-day'} is-${weather}${places.length ? '' : ' no-places'}${tabs.length ? ' has-tabs' : ''}${showToys ? ' has-note' : ''}${pokemon ? ' has-balloon' : ''}`}
      style={{'--cars': longest, '--across': Math.max(4, Math.ceil((longest + 1) / 2)), '--down': longest > 3 ? 2 : 1}}
      onPointerDown={sprinkle}
      onPointerMove={drag}
      onPointerUp={stopDrag}
      onPointerCancel={stopDrag}
    >
      <div className="km-sky-night" aria-hidden="true">
        {Array.from({length: 22}, (_, i) => <i key={i} style={{left: `${(i * 37) % 97 + 1}%`, top: `${(i * 23) % 41 + 2}%`, animationDelay: `${(i % 7) * -0.6}s`}} />)}
      </div>
      <svg className="km-rainbow" viewBox="0 0 400 210" aria-hidden="true">
        {['#EE6C5E', '#F5A83F', '#F7D154', '#73B85C', '#4FA9D8', '#A77BCB'].map((stroke, i) => <circle key={stroke} cx="200" cy="210" r={194 - i * 14} fill="none" stroke={stroke} strokeWidth="14.5" />)}
      </svg>

      <Toy className="km-sun" label={night ? 'Wake up the sun' : 'Bring out the moon'} onPoke={() => { KIDS_SOUNDS[night ? 'day' : 'night'](); setNight(!night); }}>
        <span key={night ? 'moon' : 'sun'} className="km-rise"><SunMoonArt night={night} /></span>
      </Toy>
      {['a', 'b'].map((name) => (
        <Toy key={name} className={`km-cloud km-cloud-${name}`} label="Rain cloud" onPoke={rain}><CloudArt /></Toy>
      ))}

      <svg className="km-hills" viewBox="0 0 1000 600" preserveAspectRatio="none" aria-hidden="true">
        <path className="km-hill-1" d="M0 120Q140 20 330 90T680 60t320 60v480H0z" />
        <path className="km-hill-2" d="M0 190q220-110 480-20t520-30v460H0z" />
        <path className="km-hill-3" d="M0 380q260-60 520-10t480-20v250H0z" />
      </svg>

      {places.map(([id, place]) => (
        <PlaceButton key={id} place={place} game={byId.get(id)} opening={openingId === id} busy={Boolean(openingId)} onPlay={play} />
      ))}

      {pokemon && (
        <GameButton className="km-balloon" game={pokemon} opening={openingId === POKEMON} busy={Boolean(openingId)} onPlay={(game) => play(game, 'pop')}>
          <BalloonArt />
        </GameButton>
      )}

      <div className="km-garden">
        {FLOWERS.map((fill, i) => (
          <Toy key={fill} className="km-flower" label="Singing flower" style={{'--i': i}} onPoke={(element) => { playNote(i); move(element.querySelector('.km-svg'), WIGGLE); }}>
            <FlowerArt fill={fill} />
          </Toy>
        ))}
      </div>
      <div className="km-duck-walk">
        <Toy className="km-duck" label="Duck" onPoke={(element) => { KIDS_SOUNDS.duck(); move(element, JUMP); }}><DuckArt /></Toy>
      </div>
      <Toy
        className={`km-frog km-frog-${frogSpot}`}
        label="Frog"
        onPoke={(element) => {
          KIDS_SOUNDS.frog();
          move(element.firstElementChild, JUMP, 620);
          setFrogSpot(FROG_SPOTS[(frogSpot + 1) % FROG_SPOTS.length]);
        }}
      >
        <FrogArt />
      </Toy>

      <div className={`km-rails${tab ? ` km-in-${tab.id}` : ''}`}>
        {tabs.length > 0 && (
          <div className="km-tabs" role="group" aria-label="Kinds of games">
            {tabs.map(({id, label}) => (
              <button
                key={id}
                type="button"
                className={`km-tab km-tab-${id}`}
                aria-pressed={id === tab.id}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => openTab(id, event.currentTarget)}
              >
                <TabArt id={id} /><span>{label}</span>
              </button>
            ))}
          </div>
        )}
        <Train key={tab?.id} cars={tab ? tab.cars : cars} openingId={openingId} busy={Boolean(openingId)} onPlay={play} onOpenFridge={onOpenFridge} />
      </div>

      <div className="km-rain" aria-hidden="true">
        {weather === 'rain' && Array.from({length: 34}, (_, i) => <i key={i} style={{left: `${(i * 29) % 100}%`, animationDelay: `${((i * 7) % 10) / -14}s`}} />)}
      </div>
      <div className="km-sprinkles" aria-hidden="true">
        {sprinkles.map(({id, x, y, kind, fill}) => (
          <span
            key={id}
            className={`km-sprinkle km-${kind}-pop`}
            style={{left: x, top: y}}
            onAnimationEnd={(event) => { if (event.target === event.currentTarget) setSprinkles((now) => now.filter((item) => item.id !== id)); }}
          >
            {kind === 'flower' && <FlowerArt fill={fill} />}
            {kind === 'star' && <svg viewBox="0 0 40 40"><path d="M20 3l5 11 12 1-9 8 3 12-11-6-11 6 3-12-9-8 12-1z" fill="#FBE59A" /></svg>}
            {kind === 'bubble' && <svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="17" fill="#fff" fillOpacity="0.45" stroke="#fff" strokeWidth="2.5" /><ellipse cx="14" cy="13" rx="4" ry="3" fill="#fff" /></svg>}
          </span>
        ))}
      </div>
    </div>
  );
}
