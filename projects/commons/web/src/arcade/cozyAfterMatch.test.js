import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAfterMatch, matchRows, profileUrl } from '../../../backend/arcade/game_web/cozy-after-match.mjs';

const panel = () => document.querySelector('.cozy-after');
const button = (name) => [...panel().querySelectorAll('button')].find((node) => node.textContent === name);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

it('shows only the numbers the game knows', () => {
  expect(matchRows({ kills: 14, deaths: 9, score: 1400, extras: { streak: 5, weapon: 'MP5K' } }))
    .toEqual([['Kills / deaths', '14 / 9'], ['Score', '1,400'], ['Best streak', '5']]);
  expect(matchRows({ kills: 90, extras: { round: 14 } })).toEqual([['Kills', '90'], ['Round reached', '14']]);
  expect(matchRows({})).toEqual([]);
});

it('says whether the match was saved', () => {
  const after = createAfterMatch({});
  after.show({ result: 'won' });
  expect(panel().textContent).toContain('VictorySaving…');
  after.show({ result: 'won' }, { saved: null });
  expect(panel().textContent).toContain('Not saved yet');
  after.show({}, { saved: { rank: { level: 3, level_before: 2, left: 100, fraction: 0.5 } } });
  expect(panel().textContent).toContain('Match over');
  expect(panel().textContent).toContain('Level up: 2 to 3');
  expect(panel().textContent).toContain('100 XP to level 4');
  expect(panel().textContent).toContain('Saved to your profile');
  after.show({}, { saved: { refused: 'Invalid match result: mode' } });
  expect(panel().textContent).toContain('This match could not be saved.');
  after.show({}, { title: 'Waiting for your friends', rows: [], saved: false });
  expect(panel().querySelector('.cozy-after-box').textContent).toBe('Waiting for your friends');
  createAfterMatch({ signedIn: false }).show({}, { saved: 'This session is not being saved.' });
  expect(document.body.textContent).toContain('This session is not being saved.');
  createAfterMatch({ signedIn: false }).show({});
  expect(document.body.textContent).toContain('Sign in on Cozy Commons');
});

it('takes the look of a game without changing what it does', () => {
  const art = document.createElement('canvas');
  const css = '.cozy-after { --after-accent: #7cf; } .cozy-after[data-result="won"] { --after-accent: #fc6; }';
  const after = createAfterMatch({ onAgain: vi.fn(), theme: { css, art } });
  after.show({ result: 'won', kills: 3 }, { rows: [['Command posts', '4']] });
  after.open();
  expect(panel().dataset.result).toBe('won');
  expect(getComputedStyle(panel()).getPropertyValue('--after-accent').trim()).toBe('#fc6');
  expect(art.parentNode.getAttribute('aria-hidden')).toBe('true');
  expect(panel().textContent).toContain('VictoryCommand posts4');
  after.show({}, { saved: null });
  expect(panel().dataset.result).toBe('');
  expect(panel().contains(art)).toBe(true);
  expect(button('Play again').hidden).toBe(false);
});

it('lists both teams, finds the player, and leaves the list alone when only the save changed', () => {
  const after = createAfterMatch({ onAgain: vi.fn(), onLobby: vi.fn(), onLeave: vi.fn() });
  after.show({ result: 'won' });
  expect(panel().querySelector('.cozy-after-board').hidden).toBe(true);
  const board = {
    title: 'Dome', line: 'Domination', columns: ['Player', 'Kills', 'Deaths'],
    teams: [
      { name: 'Red', note: '200 points', ours: true, players: [{ name: 'Ann', tag: 'You', me: true, cells: [9, 0] }] },
      { name: 'Blue', players: [{ name: 'Bo', cells: [{ value: 0, best: false }, { value: 4, best: true }] }] },
    ],
  };
  after.show({ result: 'won' }, { board, news: 'New record', saved: 'Not saved: a test match.' });
  after.open();
  const tables = [...panel().querySelectorAll('table')];
  expect(tables.map((table) => table.textContent)).toEqual(['Red200 pointsPlayerKillsDeathsAnnYou90', 'BluePlayerKillsDeathsBo04']);
  expect([...panel().querySelectorAll('.cozy-after-best')].map((cell) => cell.textContent)).toEqual(['4']);
  expect(tables.map((table) => table.className)).toEqual(['cozy-after-ours', '']);
  expect(panel().querySelector('.cozy-after-me').textContent).toBe('AnnYou90');
  expect(panel().querySelector('.cozy-after-box').textContent).toBe('VictoryNew recordNot saved: a test match.');
  after.show({ result: 'won' }, { board, saved: null });
  expect(panel().querySelector('table')).toBe(tables[0]);
  after.show({});
  expect(panel().querySelector('.cozy-after-board').hidden).toBe(true);
});

it('changes what comes next while it is up', () => {
  const onLeave = vi.fn();
  const after = createAfterMatch({ onAgain: vi.fn(), onLobby: vi.fn(), onLeave });
  after.open();
  after.offer({ note: 'The host picks the next battle.', again: '', lobby: '' });
  expect([...panel().querySelectorAll('button')].filter((node) => !node.hidden).map((node) => node.textContent)).toEqual(['Return to lobby']);
  expect(panel().textContent).toContain('The host picks the next battle.');
  after.offer({ again: 'Continue' });
  expect(button('Continue').hidden).toBe(false);
  expect(button('Change match').hidden).toBe(false);
  button('Return to lobby').click();
  expect(onLeave).toHaveBeenCalledTimes(1);
});

it('leads with what happened in this game', () => {
  const graph = document.createElement('canvas');
  createAfterMatch({}).show({ result: 'won' }, {
    news: 'You took the last command post.',
    highlights: [{ label: 'Command posts taken', value: 4, best: true }, { label: 'Vehicles destroyed', value: 0 }],
    feature: graph,
    rows: [],
  });
  const box = panel().querySelector('.cozy-after-box');
  expect(box.textContent).toContain('VictoryYou took the last command post.Command posts taken (your best)4Vehicles destroyed0Saving…');
  expect(box.contains(graph)).toBe(true);
  expect(box.querySelectorAll('dl')).toHaveLength(1);
  expect(box.querySelectorAll('.best')).toHaveLength(1);
});

it('names who won each award', () => {
  const after = createAfterMatch({});
  after.show({ result: 'lost' });
  const box = panel().querySelector('.cozy-after-awards');
  expect(box.hidden).toBe(true);
  after.show({ result: 'lost' }, { awards: [{ label: 'Tank Buster', winner: 'Hugo (3)', mine: true }, { label: 'Dead Eye', winner: 'Ada (7)' }] });
  expect(box.hidden).toBe(false);
  expect(box.textContent).toBe('AwardsTank BusterHugo (3)Dead EyeAda (7)');
  expect(box.querySelector('.mine').textContent).toBe('Tank BusterHugo (3)');
});

it('links to the profile from the hosts that serve games', () => {
  expect(profileUrl('api.example.test')).toBe('https://example.test/arcade/profile');
  expect(profileUrl('play.example.test')).toBe('https://example.test/arcade/profile');
  expect(profileUrl('localhost')).toBe('');
});

it('starts the next match once, by click or by the clock', () => {
  const onAgain = vi.fn();
  const after = createAfterMatch({ onAgain });
  after.open({ seconds: 3 });
  expect(panel().textContent).toContain('Next match in 3 seconds');
  expect(document.activeElement).toBe(panel());
  vi.advanceTimersByTime(10_000);
  expect(onAgain).toHaveBeenCalledTimes(1);
  after.close();
  expect(panel().hidden).toBe(true);
  after.open({ seconds: 3 });
  button('Play again').click();
  vi.advanceTimersByTime(10_000);
  expect(onAgain).toHaveBeenCalledTimes(2);
});

it('lets a guest leave while the host decides, and keeps keys from the game', () => {
  const onLobby = vi.fn();
  const keys = vi.fn();
  document.addEventListener('keydown', keys);
  const after = createAfterMatch({ onAgain: vi.fn(), onLobby });
  after.open({ waitingFor: 'Waiting for the host' });
  expect(button('Play again').hidden).toBe(true);
  button('Change match').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  button('Change match').click();
  expect(keys).not.toHaveBeenCalled();
  document.removeEventListener('keydown', keys);
  expect(onLobby).toHaveBeenCalledTimes(1);
});

it('lets the game see a key released that was held when the match ended', () => {
  const released = vi.fn();
  document.addEventListener('keyup', released, { once: true });
  createAfterMatch({}).open();
  document.activeElement.dispatchEvent(new KeyboardEvent('keyup', { key: 'w', bubbles: true }));
  expect(released).toHaveBeenCalledTimes(1);
});

it('shows inside a full-screen stage, and leaves full screen when that is a bare canvas', () => {
  const stage = document.createElement('div');
  const canvas = document.createElement('canvas');
  document.body.append(stage, canvas);
  const leave = vi.fn();
  document.exitFullscreen = leave;
  let full = stage;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => full });
  const after = createAfterMatch({});
  after.open();
  expect(panel().parentNode).toBe(stage);
  full = null;
  document.dispatchEvent(new Event('fullscreenchange'));
  expect(panel().parentNode).toBe(document.body);
  expect(document.activeElement).toBe(panel());
  after.close();
  full = canvas;
  after.open();
  expect(leave).toHaveBeenCalledTimes(1);
  expect(panel().parentNode).toBe(document.body);
  delete document.fullscreenElement;
  delete document.exitFullscreen;
});
