const KEY = 'arcade.kids.stars.v1';
export const BELT = 5;
const HEAD_START = 2;
export const TALLEST = 12;

const whole = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

export function loadStars() {
  try {
    const {points, seen} = JSON.parse(localStorage.getItem(KEY)) || {};
    return {points: whole(points), seen: Math.min(whole(seen), whole(points))};
  } catch {
    return {points: 0, seen: 0};
  }
}

function save(stars) {
  try { localStorage.setItem(KEY, JSON.stringify(stars)); } catch { /* Private browsing: the tree starts again. */ }
}

// Games keep their own count on the player's origin and tell this page the total.
export function keepStars(points) {
  const kept = loadStars();
  if (whole(points) > kept.points) save({...kept, points: whole(points)});
}

export function sawStars() {
  const {points} = loadStars();
  save({points, seen: points});
}

// The games' own five-star belt starts with two filled, so the tree grows on the same star as Bear's present.
export function growth(points) {
  const filled = points + HEAD_START;
  return {size: Math.min(TALLEST, Math.floor(filled / BELT)), stars: filled % BELT};
}
