import React, {memo, useEffect, useRef, useState} from 'react';
import {FriendArt, FriendFace, GameArt, MoonPartyArt, PeekersArt, WORLD_ART} from './kidsArt.jsx';
import {KIDS_SOUNDS} from './kidsSounds.js';
import {keepFriends, loadFriends} from './kidsTrain.js';
import {playerAssetUrl} from './playerOrigin';
import './kids-world.css';

const ANYTHING_ELSE = 'fair';
const WORLD = [
  {id: 'road', friend: 'cow', games: ['element-sandbox', 'fire-truck', 'bus-ride', 'big-dig', 'choo-choo', 'car-wash', 'hill-bike', 'gobble-town']},
  {id: 'garden', friend: 'bear', games: ['pizza-oven', 'cake-party', 'giant-garden', 'squish-slice', 'orchard-drop', 'bear-house', 'fluff-salon']},
  {id: 'pond', friend: 'pig', games: ['splash-pond', 'river-ferry', 'fish-stack', 'duckling-dash', 'brush-brush', 'wash-day']},
  {id: 'fair', friend: 'cat', games: ['balloon-parade', 'toy-claw', 'animal-band', 'bubble-meadow', 'marble-run', 'pin-rescue', 'woodblock-shapes']},
  {id: 'cave', friend: 'bunny', games: ['dino-eggs', 'animal-walk', 'color-pour', 'pebble-swap', 'snow-friends']},
  {id: 'space', games: ['rocket-ride']},
];
const HOP = [{transform: 'none'}, {transform: 'translateY(-14%) rotate(-5deg)'}, {transform: 'translateY(0) rotate(5deg)'}, {transform: 'none'}];

function settle(cars) {
  const homes = new Map(WORLD.flatMap(({id, games}) => games.map((game) => [game, id])));
  return WORLD.map((place) => {
    const here = cars.filter(({key}) => (homes.get(key) || ANYTHING_ELSE) === place.id);
    const seat = ({key}) => (place.games.includes(key) ? place.games.indexOf(key) : place.games.length);
    return {...place, cars: here.sort((a, b) => seat(a) - seat(b))};
  }).filter(({id, cars: here}) => here.length > 0 || id === 'space');
}

function hop(element) {
  if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) element.animate?.(HOP, {duration: 480, easing: 'ease-out'});
}

function KidsWorld({cars, day, openingId, onPlay, onWarm, onOpenFridge}) {
  const [found, setFound] = useState(() => loadFriends(day));
  const root = useRef(null);
  const places = settle(cars);
  const friends = places.flatMap(({friend}) => friend || []);
  const here = friends.filter((friend) => found.includes(friend));
  const shape = places.map((place) => place.cars.length).join();

  useEffect(() => {
    const spots = [...root.current.querySelectorAll('.kw-spot')];
    if (typeof IntersectionObserver === 'undefined') {
      spots.forEach((spot) => spot.classList.add('is-seen'));
      return undefined;
    }
    const arrive = new IntersectionObserver((entries) => entries.forEach(({isIntersecting, target}) => {
      if (!isIntersecting) return;
      target.classList.add('is-seen');
      arrive.unobserve(target);
    }), {rootMargin: '0px 0px -7% 0px'});
    const rest = new IntersectionObserver((entries) => entries.forEach(({isIntersecting, target}) => target.classList.toggle('is-away', !isIntersecting)));
    spots.forEach((spot) => arrive.observe(spot));
    root.current.querySelectorAll('.kw-place').forEach((place) => rest.observe(place));
    return () => { arrive.disconnect(); rest.disconnect(); };
  }, [shape]);

  const find = (friend, element) => {
    KIDS_SOUNDS[friend]();
    if (found.includes(friend)) {
      hop(element);
      return;
    }
    const next = [...found, friend];
    keepFriends(day, next);
    setFound(next);
    if (friends.every((each) => next.includes(each))) setTimeout(KIDS_SOUNDS.rainbow, 500);
  };

  const party = (element) => {
    hop(element);
    if (here.length === friends.length) KIDS_SOUNDS.rainbow();
    else if (here.length) KIDS_SOUNDS[here[here.length - 1]]();
    else KIDS_SOUNDS.pop();
  };

  return (
    <div className="kw-world" role="region" aria-label="Every game" ref={root}>
      {places.map(({id, friend, cars: games}, index) => {
        const Scene = WORLD_ART[id];
        return (
          <section key={id} className={`kw-place kw-${id}`}>
            {index === 0 ? <div className="kw-peekers" aria-hidden="true"><PeekersArt /></div> : <svg className="kw-edge" viewBox="0 0 1000 60" preserveAspectRatio="none" aria-hidden="true"><path d={id === 'cave' || id === 'space' ? 'M0 60V26l60 16 70-30 80 34 90-24 80 26 90-38 70 28 90-14 80 24 90-34 80 32 70-26 50 12v52z' : 'M0 60V30Q62 0 125 30t125 0 125 0 125 0 125 0 125 0 125 0 125 0v30z'} /></svg>}
            <Scene />
            <ul className="kw-spots">
              {games.map(({key, game, item}) => (
                <li key={key} className="kw-spot">
                  <button
                    type="button"
                    className={`kw-game${game && openingId === game.id ? ' is-opening' : ''}`}
                    aria-label={game ? `Play ${game.title}` : item.label}
                    aria-disabled={Boolean(openingId)}
                    onPointerDown={() => game && onWarm?.(game)}
                    onClick={() => (game ? onPlay(game, 'pop') : onOpenFridge(item))}
                  >
                    <GameArt id={game?.id} thumb={playerAssetUrl(game?.thumb_url)} />
                    <span className="km-sign">{game ? game.title : item.label}</span>
                  </button>
                </li>
              ))}
              {friend && (
                <li className="kw-spot">
                  <button type="button" className={`kw-game kw-friend${found.includes(friend) ? ' is-found' : ''}`} aria-label={found.includes(friend) ? `Hello, ${friend}` : 'Who is hiding?'} onClick={(event) => find(friend, event.currentTarget)}>
                    <FriendArt kind={friend} />
                  </button>
                </li>
              )}
              {id === 'space' && friends.length > 0 && (
                <li className="kw-spot kw-party">
                  <button type="button" className={`kw-game${here.length === friends.length ? ' is-party' : ''}`} aria-label={`Moon party, ${here.length} of ${friends.length} friends found`} onClick={(event) => party(event.currentTarget)}>
                    <MoonPartyArt friends={friends} here={here} />
                    <span className="km-sign">
                      {here.length === friends.length ? 'Everyone is here!' : (
                        <span className="kw-faces">
                          {friends.map((kind) => <span key={kind} className={`kw-face${here.includes(kind) ? ' is-here' : ''}`}><FriendFace kind={kind} /></span>)}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              )}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export default memo(KidsWorld);
