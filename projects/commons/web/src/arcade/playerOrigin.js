import {getUrl} from '../api';

function trimmed(value) {
  return (value || '').trim().replace(/\/+$/, '');
}

export function playerBase({playerOrigin = import.meta.env.VITE_ARCADE_PLAYER_ORIGIN, apiUrl} = {}) {
  return trimmed(playerOrigin) || trimmed(apiUrl ?? getUrl());
}

export function playerAssetUrl(path, origins) {
  if (!path || typeof path !== 'string' || !path.startsWith('/')) return null;
  return playerBase(origins) + path;
}
