import {playerAssetUrl} from './playerOrigin';

export const LOBBY_PATHS = {'halo-ce': '/arcade/halo', openbf: '/arcade/openbf', bo1: '/arcade/bo1', mw2: '/arcade/mw3', 'mw2-maps': '/arcade/mw2', 'minecraft-beta': '/arcade/minecraft', h1: '/arcade/h1'};

export function gameLink(id) {
  return LOBBY_PATHS[id] || '/arcade?game=' + encodeURIComponent(id);
}

export function resolveThumb(game) {
  const raw = game?.thumb_url;
  if (!raw) return null;
  return /^https?:\/\//i.test(raw) ? raw : playerAssetUrl(raw);
}
