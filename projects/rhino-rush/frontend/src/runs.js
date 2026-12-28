// The manor numbers its rooms out of order: the crossing and cauldron finish level nine, and the locked door opens twelve.
const rooms = { 0: 9, 1: 9, 2: 12 };

// Watches what the game reports to its HUD and calls `onClear` once for each level cleared.
export function trackRuns(onClear, now) {
  let level = null;
  let score = 0;
  let began = 0;
  let cleared = false;
  function clear() {
    cleared = true;
    onClear({ level, score, duration_ms: Math.max(1, Math.round(now() - began)) });
  }
  function begin(next) {
    level = next;
    began = now();
    cleared = false;
  }
  return (hud) => {
    // Dialogue updates and cutscene captions carry no level.
    if (typeof hud?.level !== 'number') return;
    const next = hud.haunt ? (rooms[hud.level] ?? hud.level) : hud.level;
    score = hud.score ?? score;
    if (level === null) begin(next);
    else if (next !== level) {
      if (!cleared && next === level + 1) clear();
      begin(next);
    }
    const done = hud.finishedTrail || (hud.rush && hud.won) || (hud.haunt && hud.complete);
    if (done && !cleared) clear();
    else if (!done && cleared) begin(level);
  };
}

// Milliseconds with the page in view. The game stops drawing while it is hidden.
export function playClock() {
  let away = 0;
  let left = document.hidden ? performance.now() : null;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) left ??= performance.now();
    else if (left !== null) {
      away += performance.now() - left;
      left = null;
    }
  });
  return () => (left ?? performance.now()) - away;
}

export function clock(ms) {
  const seconds = Math.round(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
