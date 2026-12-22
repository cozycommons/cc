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

export function webBundleHash({launch_url: launchUrl, game, profile_token: profileToken}) {
  const params = new URLSearchParams();
  if (profileToken) params.set('profile', profileToken);
  if (game && /^[a-z0-9-]+$/.test(game)) {
    params.set('fridge_api', `${launchUrl.replace(/[?#].*$/, '').replace(/\/?$/, '/')}arcade/${game}/fridge`);
  }
  return params.toString();
}
