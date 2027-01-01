import {MODES} from './games';

const RECENT_KEY = 'arcade.recent';
const MAX_RECENT = 6;

export function recentGames() {
  try {
    const saved = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter(entry => typeof entry?.id === 'string' && Number.isFinite(entry.at)) : [];
  } catch {
    return [];
  }
}

export function rememberGame(game) {
  const id = MODES[game] ? 'rstris' : game;
  const next = [{id, at: Date.now()}, ...recentGames().filter(entry => entry.id !== id)].slice(0, MAX_RECENT);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* private window */ }
}

export function playedWhen(at, now = Date.now()) {
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days <= 0) return 'Played today';
  if (days === 1) return 'Played yesterday';
  if (days < 30) return `Played ${days} days ago`;
  return 'Played a while ago';
}
