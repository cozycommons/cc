const KEY = 'arcade.kids.train.v1';
const FRIENDS_KEY = 'arcade.kids.friends.v1';
const FAVOURITES = 4;
const NEW_TODAY = 3;
const STARTERS = ['choo-choo', 'gobble-town', 'animal-band', 'giant-garden'];
const ORDER = ['choo-choo', 'gobble-town', 'animal-band', 'giant-garden', 'color-pour', 'hill-bike', 'element-sandbox', 'pin-rescue', 'big-dig', 'marble-run', 'orchard-drop', 'animal-walk', 'rocket-ride'];

// Fewer, deeper games: these stay published and keep a child's progress, but leave the shelf.
const RESTING = new Set([
  'balloon-parade', 'brush-brush', 'bubble-meadow', 'bus-ride', 'cake-party', 'car-wash', 'duckling-dash',
  'fire-truck', 'fish-stack', 'fluff-salon', 'pebble-swap', 'river-ferry', 'snow-friends', 'splash-pond',
  'squish-slice', 'toy-claw', 'wash-day', 'woodblock-shapes',
]);
const TINY = new Set(['peekaboo-meadow', 'bath-time', 'snack-time', 'bedtime']);
// New or made over. Take a game out once it is no longer news.
export const NEW_GAMES = new Set(['element-sandbox', 'color-pour', 'hill-bike', 'giant-garden']);

export const isNewGame = (id) => NEW_GAMES.has(id);

export function onShelf({id}, preset) {
  return !RESTING.has(id) && (preset === 'toddler' || !TINY.has(id));
}

const place = (list, key) => (list.includes(key) ? list.indexOf(key) : list.length);

function inOrder(cars) {
  return [...cars].sort((a, b) => place(ORDER, a.key) - place(ORDER, b.key));
}

export function today(now = new Date()) {
  return Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 864e5);
}

export function loadTrain() {
  try {
    const {plays, day, favourites} = JSON.parse(localStorage.getItem(KEY)) || {};
    return {plays: plays && typeof plays === 'object' ? plays : {}, day, favourites: Array.isArray(favourites) ? favourites : []};
  } catch {
    return {plays: {}, favourites: []};
  }
}

function save(train) {
  try { localStorage.setItem(KEY, JSON.stringify(train)); } catch { /* Private browsing: nothing is remembered. */ }
}

export function keepFavourites(day, favourites) {
  save({...loadTrain(), day, favourites});
}

export function countPlay(key) {
  const train = loadTrain();
  save({...train, plays: {...train.plays, [key]: (Number(train.plays[key]) || 0) + 1}});
}

// The animals hide again each day.
export function loadFriends(day) {
  try {
    const {day: when, found} = JSON.parse(localStorage.getItem(FRIENDS_KEY)) || {};
    return when === day && Array.isArray(found) ? found : [];
  } catch {
    return [];
  }
}

export function keepFriends(day, found) {
  try { localStorage.setItem(FRIENDS_KEY, JSON.stringify({day, found})); } catch { /* Private browsing: nothing is remembered. */ }
}

// Favourites change at most once a day and keep their seats, because small children find a game by where it is.
export function pickTrain(cars, {plays, day: chosen, favourites}, day) {
  if (cars.length <= FAVOURITES + NEW_TODAY + 1) return {cars, favourites: null};
  const all = inOrder(cars);
  const byKey = new Map(all.map((car) => [car.key, car]));
  let seats = favourites;
  if (chosen !== day || seats.length !== FAVOURITES || new Set(seats).size !== FAVOURITES || seats.some((key) => !byKey.has(key))) {
    const best = all.map(({key}) => key)
      .sort((a, b) => (Number(plays[b]) || 0) - (Number(plays[a]) || 0) || place(STARTERS, a) - place(STARTERS, b))
      .slice(0, FAVOURITES);
    const kept = [];
    const used = new Set();
    for (let i = 0; i < FAVOURITES; i++) {
      const key = favourites[i];
      if (best.includes(key) && !used.has(key)) {
        kept[i] = key;
        used.add(key);
      }
    }
    const next = best.filter((key) => !used.has(key));
    seats = Array.from({length: FAVOURITES}, (_, i) => kept[i] ?? next.shift()).filter((key) => byKey.has(key));
  }
  const rest = all.filter(({key}) => !seats.includes(key));
  const step = Math.ceil(rest.length / NEW_TODAY);
  const picks = new Set();
  for (let i = 0; picks.size < Math.min(NEW_TODAY, rest.length); i++) picks.add(rest[(day % step + i * step + Math.floor(i / NEW_TODAY)) % rest.length]);
  return {cars: [...seats.map((key) => byKey.get(key)), ...picks], favourites: seats};
}
