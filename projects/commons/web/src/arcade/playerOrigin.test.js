import {describe, expect, it} from 'vitest';

import {playerAssetUrl, playerBase, webBundleHash, webBundleQuery} from './playerOrigin.js';

const API = 'https://api.example.test/';
const PLAYER = 'https://play.example.test/';
const THUMB = '/arcade/v/' + 'a'.repeat(64) + '/assets/thumbs/sprint.png';

describe('playerBase', () => {
  it('prefers the player origin, trimmed', () => {
    expect(playerBase({playerOrigin: ' ' + PLAYER + '/ ', apiUrl: API})).toBe('https://play.example.test');
  });

  it('falls back to the API origin when no player origin is set', () => {
    expect(playerBase({playerOrigin: '', apiUrl: API})).toBe('https://api.example.test');
  });
});

describe('playerAssetUrl', () => {
  it('serves package assets from the player origin', () => {
    expect(playerAssetUrl(THUMB, {playerOrigin: PLAYER, apiUrl: API})).toBe('https://play.example.test' + THUMB);
  });

  it('serves package assets from the API origin without a player origin', () => {
    expect(playerAssetUrl(THUMB, {playerOrigin: '', apiUrl: API})).toBe('https://api.example.test' + THUMB);
  });

  it('rejects anything but a root-relative path', () => {
    expect(playerAssetUrl('https://evil.test/x.png', {playerOrigin: PLAYER, apiUrl: API})).toBeNull();
    expect(playerAssetUrl(null, {playerOrigin: PLAYER, apiUrl: API})).toBeNull();
    expect(playerAssetUrl(42, {playerOrigin: PLAYER, apiUrl: API})).toBeNull();
  });
});

describe('webBundleHash', () => {
  it('hands the game its profile token and a Fridge API path under the launch ticket', () => {
    const hash = new URLSearchParams(webBundleHash({
      launch_url: 'http://api.example.test/arcade/w/wl.tok/',
      game: 'mw2',
      profile_token: 'wp.tok',
    }));
    expect(hash.get('profile')).toBe('wp.tok');
    expect(hash.get('fridge_api')).toBe('/arcade/w/wl.tok/arcade/mw2/fridge');
  });

  it('gives the handheld player the save vault and the game to open', () => {
    const launch = {launch_url: 'https://play.example.test/arcade/w/wl.tok/', game: 'handheld'};
    expect(webBundleHash(launch, 7)).toBe(new URLSearchParams({fridge_api: '/arcade/w/wl.tok/arcade/handheld/fridge',
      vault_api: '/arcade/w/wl.tok/arcade/handheld/vault', game: '7'}).toString());
    expect(new URLSearchParams(webBundleHash(launch)).has('game')).toBe(false);
    expect(new URLSearchParams(webBundleHash({...launch, game: 'mw2'})).has('vault_api')).toBe(false);
    expect(new URLSearchParams(webBundleHash({...launch, game: 'pokemon-gen1'})).get('vault_api')).toBe('/arcade/w/wl.tok/arcade/pokemon-gen1/vault');
  });

  it('omits the Fridge API for an unexpected game id', () => {
    const hash = new URLSearchParams(webBundleHash({launch_url: 'https://play.example.test/arcade/w/wl.tok/', game: '../x'}));
    expect(hash.has('fridge_api')).toBe(false);
  });
});

describe('webBundleQuery', () => {
  it('starts Modern Warfare in a match with bots', () => {
    expect(webBundleQuery({game: 'mw2'}, null)).toBe('?play=1&bots=4');
  });

  it('keeps the room for a friend joining by link', () => {
    expect(webBundleQuery({game: 'mw2'}, 'room-1234')).toBe('?play=1&bots=4&room=room-1234');
    expect(webBundleQuery({game: 'pinball'}, 'room-1234')).toBe('?room=room-1234');
  });

  it('adds nothing for other games or an unsafe room', () => {
    expect(webBundleQuery({game: 'pinball'}, '../x')).toBe('');
  });
});
