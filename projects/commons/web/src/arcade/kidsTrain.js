const KEY = 'arcade.kids.train.v1';
const FRIENDS_KEY = 'arcade.kids.friends.v1';
const LEAD = 'element-sandbox';
const FAVOURITES = 4;
const NEW_TODAY = 3;
const STARTERS = ['fire-truck', 'bubble-meadow', 'pizza-oven', 'dino-eggs'];
const ORDER = [
  'peekaboo-meadow', 'bath-time', 'snack-time', 'bedtime', 'pokemon-gen1',
  'animal-band', 'animal-walk', 'dino-eggs', 'duckling-dash', 'fluff-salon', 'snow-friends', 'splash-pond', 'fish-stack',
  'fire-truck', 'choo-choo', 'big-dig', 'bus-ride', 'rocket-ride', 'hill-bike', 'river-ferry', 'car-wash',
  'wash-day', 'brush-brush', 'giant-garden', 'pizza-oven', 'cake-party', 'squish-slice', 'orchard-drop', 'gobble-town',
  'bubble-meadow', 'balloon-parade', 'bear-house', 'woodblock-shapes', 'toy-claw', 'marble-run', 'pin-rescue', 'color-pour', 'pebble-swap', 'element-sandbox',
];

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
  const lead = cars.filter(({key}) => key === LEAD);
  const held = FAVOURITES - lead.length;
  const all = inOrder(cars.filter(({key}) => key !== LEAD));
  const byKey = new Map(all.map((car) => [car.key, car]));
  let seats = favourites;
  if (chosen !== day || seats.length !== held || new Set(seats).size !== held || seats.some((key) => !byKey.has(key))) {
    const best = all.map(({key}) => key)
      .sort((a, b) => (Number(plays[b]) || 0) - (Number(plays[a]) || 0) || place(STARTERS, a) - place(STARTERS, b))
      .slice(0, held);
    const kept = [];
    const used = new Set();
    for (let i = 0; i < held; i++) {
      const key = favourites[i];
      if (best.includes(key) && !used.has(key)) {
        kept[i] = key;
        used.add(key);
      }
    }
    const next = best.filter((key) => !used.has(key));
    seats = Array.from({length: held}, (_, i) => kept[i] ?? next.shift()).filter((key) => byKey.has(key));
  }
  const rest = all.filter(({key}) => !seats.includes(key));
  const step = Math.ceil(rest.length / NEW_TODAY);
  const picks = new Set();
  for (let i = 0; picks.size < Math.min(NEW_TODAY, rest.length); i++) picks.add(rest[(day % step + i * step + Math.floor(i / NEW_TODAY)) % rest.length]);
  return {cars: [...lead, ...seats.map((key) => byKey.get(key)), ...picks], favourites: seats};
}
