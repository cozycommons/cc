import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {BalloonArt, CabooseArt, CarArt, CloudArt, DuckArt, EngineArt, FlowerArt, FrogArt, PLACES, POKEMON, SunMoonArt} from './kidsArt.jsx';
import {KIDS_SOUNDS, playNote, setKidsMuted, unlockKidsSound} from './kidsSounds.js';
import KidsNewBadge from './KidsNewBadge.jsx';
import KidsTree from './KidsTree.jsx';
import KidsWorld from './KidsWorld.jsx';
import {countPlay, isNewGame, keepFavourites, loadTrain, pickTrain, today} from './kidsTrain.js';
import {playerAssetUrl} from './playerOrigin';
import './kids-meadow.css';

const FLOWERS = ['#EE6C5E', '#F5A83F', '#F7D154', '#B78BD8', '#6FA8E8', '#F292B4'];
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
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => onPoke(event.currentTarget)}
      {...rest}
    >
      {children}
    </button>
  );
}

function GameButton({className, game, opening, busy, onPlay, onWarm, children}) {
  const fresh = isNewGame(game.id);
  return (
    <button
      type="button"
      className={`${className}${opening ? ' is-opening' : ''}`}
      aria-label={`Play ${game.title}`}
      aria-description={fresh ? 'New' : undefined}
      aria-disabled={busy}
      onPointerDown={(event) => { event.stopPropagation(); onWarm?.(game); }}
      onClick={() => onPlay(game)}
    >
      {children}
      <span className="km-sign">{game.title}</span>
      {fresh && <KidsNewBadge />}
    </button>
  );
}

function PlaceButton({place, game, opening, busy, onPlay, onWarm}) {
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
      onPlay={() => onPlay(game, sound, 'meadow')}
      onWarm={onWarm}
    >
      {art}
    </GameButton>
  );
}

function Train({cars, openingId, busy, onPlay, onWarm, onOpenFridge, onAll}) {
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
              <GameButton className="km-car" game={car.game} opening={openingId === car.game.id} busy={busy} onPlay={(game) => onPlay(game, 'toot', 'train')} onWarm={onWarm}>
                <CarArt id={car.game.id} index={index} thumb={playerAssetUrl(car.game.thumb_url)} />
              </GameButton>
            ) : (
              <button type="button" className="km-car" aria-label={car.item.label} onClick={() => onOpenFridge(car.item)}>
                <CarArt index={index} /><span className="km-sign">{car.item.label}</span>
              </button>
            )}
          </li>
        ))}
        {onAll && (
          <li>
            <button type="button" className="km-car" aria-label="More games" onClick={onAll}><CabooseArt /><span className="km-sign">More games</span></button>
          </li>
        )}
      </ul>
    </div>
  );
}

const PULL = 70;

export function glide(scroller, top) {
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  scroller?.scrollTo?.({top, behavior: calm ? 'auto' : 'smooth'});
}

export default function KidsMeadow({games, fridgeItems, ready, guest, muted, openingId, scroller, spot, onAway, onPlay, onWarm, onOpenFridge}) {
  const [night, setNight] = useState(isNightNow);
  const [weather, setWeather] = useState('clear');
  const [frogSpot, setFrogSpot] = useState(0);
  const [sprinkles, setSprinkles] = useState([]);
  const nextId = useRef(0);
  const trail = useRef(null);
  const home = useRef(null);
  const pull = useRef(null);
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
  const [memory] = useState(loadTrain);
  const day = today();
  const train = useMemo(() => pickTrain(cars, memory, day), [cars, memory, day]);
  const more = Boolean(train.favourites);
  const slots = train.cars.length + (more ? 2 : 1);

  useEffect(() => { if (train.favourites) keepFavourites(day, train.favourites); }, [train, day]);

  const play = useCallback((game, sound, entrySource = 'meadow') => {
    if (openingId) return;
    KIDS_SOUNDS[sound]();
    KIDS_SOUNDS.open();
    countPlay(game.id);
    onPlay(game, {entrySource});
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

  useLayoutEffect(() => { if (more) scroller.current.scrollTop = spot.current; }, [more, scroller, spot]);

  const travel = () => {
    KIDS_SOUNDS.toot();
    glide(scroller.current, home.current.offsetHeight);
  };

  const scrolled = ({currentTarget: {scrollTop, clientHeight}}) => {
    spot.current = scrollTop;
    onAway(scrollTop > clientHeight * 0.45);
  };

  const pullEnd = ({changedTouches: [touch]}) => {
    const from = pull.current;
    pull.current = null;
    if (from && touch.clientY - from.y > PULL && touch.clientY - from.y > 2 * Math.abs(touch.clientX - from.x)) travel();
  };

  return (
    <div
      className={`kw ${night ? 'is-night' : 'is-day'}${more ? ' has-more' : ''}`}
      ref={scroller}
      onScroll={scrolled}
      onTouchStart={({touches}) => { pull.current = more && touches.length === 1 && scroller.current.scrollTop <= 0 ? {x: touches[0].clientX, y: touches[0].clientY} : null; }}
      onTouchEnd={pullEnd}
      onTouchCancel={() => { pull.current = null; }}
    >
      <div
        ref={home}
        className={`km ${night ? 'is-night' : 'is-day'} is-${weather}${places.length ? '' : ' no-places'}${showToys ? ' has-note' : ''}${pokemon ? ' has-balloon' : ''}`}
        style={{'--slots': Math.max(slots, 4), '--by-3': Math.ceil(slots / 3), '--by-5': Math.ceil(slots / 5)}}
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
          <PlaceButton key={id} place={place} game={byId.get(id)} opening={openingId === id} busy={Boolean(openingId)} onPlay={play} onWarm={onWarm} />
        ))}

        {pokemon && (
          <GameButton className="km-balloon" game={pokemon} opening={openingId === POKEMON} busy={Boolean(openingId)} onPlay={(game) => play(game, 'pop', 'balloon')} onWarm={onWarm}>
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
        <KidsTree />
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

        <div className="km-rails">
          <Train cars={train.cars} openingId={openingId} busy={Boolean(openingId)} onPlay={play} onWarm={onWarm} onOpenFridge={onOpenFridge} onAll={more && travel} />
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
      {more && <KidsWorld cars={cars} day={day} openingId={openingId} onPlay={play} onWarm={onWarm} onOpenFridge={onOpenFridge} />}
    </div>
  );
}
