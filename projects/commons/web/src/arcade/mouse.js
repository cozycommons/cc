import { DEFAULT_CS, readCs } from '../../../backend/arcade/game_web/cozy-cs-sens.mjs';

export const MOUSE_KEY = 'cozy_arcade_mouse_v1';
export const DEFAULT_SENSITIVITY = DEFAULT_CS;
export const ACCOUNT_PATH = 'web-profiles/shooters';
const ACCOUNT_FILE = 'save/mouse.json';
export const MOUSE_GAMES = new Set(['mw2', 'bo1', 'halo-ce', 'openbf']);

const readDpi = (text) => (Number(text) >= 100 && Number(text) <= 32000 ? Number(text) : null);

export function mouseNumber(field, text) {
  const value = String(text ?? '').trim().replace(',', '.');
  return field === 'dpi' ? readDpi(value) : readCs(value);
}

const clean = (saved) => ({ sensitivity: mouseNumber('sensitivity', saved?.sensitivity), dpi: mouseNumber('dpi', saved?.dpi) });

export function loadMouse() {
  try { return clean(JSON.parse(localStorage.getItem(MOUSE_KEY))); } catch { return clean(null); }
}

export function accountMouse(files) {
  try { return clean(JSON.parse(atob(files[ACCOUNT_FILE]))); } catch { return null; }
}

export const withAccountMouse = (files, mouse) => ({ ...files, [ACCOUNT_FILE]: btoa(JSON.stringify(mouse)) });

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
