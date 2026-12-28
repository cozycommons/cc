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

const SAVES_TO_VAULT = ['handheld', 'pokemon-gen1'];
const DIRECT_LAUNCH = {mw2: {play: '1', bots: '4'}};

export function webBundleQuery({game}, room) {
  const params = new URLSearchParams(DIRECT_LAUNCH[game]);
  if (/^[A-Za-z0-9_-]{4,128}$/.test(room || '')) params.set('room', room);
  const query = params.toString();
  return query && `?${query}`;
}

export function webBundleHash({launch_url: launchUrl, game, profile_token: profileToken}, vaultGame) {
  const params = new URLSearchParams();
  if (profileToken) params.set('profile', profileToken);
  if (game && /^[a-z0-9-]+$/.test(game)) {
    const api = `${new URL(launchUrl).pathname.replace(/\/?$/, '/')}arcade/${game}`;
    params.set('fridge_api', `${api}/fridge`);
    if (SAVES_TO_VAULT.includes(game)) params.set('vault_api', `${api}/vault`);
  }
  if (vaultGame) params.set('game', vaultGame);
  return params.toString();
}
