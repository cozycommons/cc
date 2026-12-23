export const MOUSE_KEY = 'cozy_arcade_mouse_v1';
export const DEFAULT_SENSITIVITY = 1;
export const MOUSE_GAMES = new Set();

const RANGES = { sensitivity: [0.05, 10], dpi: [100, 32000] };

export function mouseNumber(field, text) {
  const value = Number(String(text ?? '').trim().replace(',', '.'));
  const [min, max] = RANGES[field];
  return value >= min && value <= max ? value : null;
}

export function loadMouse() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(MOUSE_KEY)); } catch { /* private window */ }
  return { sensitivity: mouseNumber('sensitivity', saved?.sensitivity), dpi: mouseNumber('dpi', saved?.dpi) };
}

export function saveMouse(mouse) {
  try { localStorage.setItem(MOUSE_KEY, JSON.stringify(mouse)); } catch { /* private window */ }
}

export function withMouse(address, game) {
  const { sensitivity } = loadMouse();
  if (!address || !MOUSE_GAMES.has(game) || sensitivity === null) return address;
  const url = new URL(address);
  url.searchParams.set('cs_sens', String(sensitivity));
  return url.toString();
}
