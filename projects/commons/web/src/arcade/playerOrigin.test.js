import {describe, expect, it} from 'vitest';

import {playerAssetUrl, playerBase, webBundleHash} from './playerOrigin.js';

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
  it('hands the game its profile token and a Fridge API under the launch ticket', () => {
    const hash = new URLSearchParams(webBundleHash({
      launch_url: 'https://play.example.test/arcade/w/wl.tok/',
      game: 'mw2',
      profile_token: 'wp.tok',
    }));
    expect(hash.get('profile')).toBe('wp.tok');
    expect(hash.get('fridge_api')).toBe('https://play.example.test/arcade/w/wl.tok/arcade/mw2/fridge');
  });

  it('omits the Fridge API for an unexpected game id', () => {
    const hash = new URLSearchParams(webBundleHash({launch_url: 'https://play.example.test/arcade/w/wl.tok/', game: '../x'}));
    expect(hash.has('fridge_api')).toBe(false);
  });
});
