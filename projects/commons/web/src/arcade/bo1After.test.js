import { describe, expect, it, vi } from 'vitest';
import { afterMatch, createAfterPanel, nextMatchNote } from '../../../backend/arcade/bo1_web/after.mjs';
import { readBoard, scoreboard } from '../../../backend/arcade/bo1_web/board.mjs';
import { matchReport, matchResult, readProgress } from '../../../backend/arcade/bo1_web/progress.mjs';
import { createAfterMatch } from '../../../backend/arcade/game_web/cozy-after-match.mjs';
import { savedGame } from './bo1SavedGame.fixture.js';

const load = (values) => readProgress(savedGame(values));
const seat = (name, values = {}) => ({ me: false, name, team: 1, score: 0, kills: 0, assists: 0, deaths: 0, extra: [0, 0], ...values });
const seen = (seats, scores = { 1: 0, 2: 0 }) => ({ seats, scores });
const values = (row) => row.cells.map((cell) => cell.value);

const before = load({ kills: 40, deaths: 30, wins: 2, xp: 100, points: 50, firstBloods: 3, headshotMedals: 9, sharedMedals: 1, sharedAmmo: 1 });
const played = {
  kills: 57, deaths: 38, wins: 3, xp: 4310, points: 580, firstBloods: 4, headshotMedals: 14, sharedMedals: 2, sharedAmmo: 2,
  score: 2180, completed: 1, matchHeadshots: 5, matchBonus: 900, matchStreak: 6, mp5kKills: 11, fragKills: 2, nemesis: '[3arc]Reznov', nemesisKilledYou: 4, nemesisKills: 6,
};

describe('Black Ops after the match', () => {
  it('reads the report and the medals the game wrote', () => {
    const report = matchReport(before, load(played));
    expect(report).toMatchObject({ result: 'won', score: 2180, headshots: 5, bonus: 900, nemesis: { name: 'Reznov', killedYou: 4, kills: 6 } });
    expect(report.medals.map(({ label, count }) => [label, count])).toEqual([['First Blood', 1], ['Headshot', 5], ['Share Package', 1]]);
  });

  it('puts them on the panel, and leaves out what the game did not report', () => {
    const view = afterMatch(matchReport(before, load(played)), null, 'tdm');
    expect(view).toMatchObject({ title: 'Victory', news: 'Team Deathmatch', board: null });
    expect(view.highlights.map(({ label, value }) => [label, value])).toEqual([['Score', '2,180'], ['Kills / deaths', '17 / 8'], ['Best streak', '6'], ['Headshots', '5']]);
    expect(view.rows).toEqual([
      ['Nemesis', 'Reznov · got you 4, you got them 6'], ['Top weapon', 'MP5K · 11 kills'], ['Match XP', '+4,210 · 900 match bonus'], ['CoD Points', '+530'],
    ]);
    const quiet = afterMatch(matchReport(before, load({ ...played, matchBonus: 0, points: 50, nemesis: '', mp5kKills: 0, fragKills: 0 })), null, 'tdm');
    expect(quiet.rows).toEqual([['Match XP', '+4,210']]);
  });

  it('shows the full report in Free-for-All, which has no win or loss', () => {
    const report = matchReport(before, load({ ...played, wins: 2 }), 'dm');
    expect(report).toMatchObject({ result: null, finished: true, streak: 6, weapon: { label: 'MP5K' } });
    expect(afterMatch(report, null, 'dm').highlights.map(({ label }) => label)).toEqual(['Score', 'Kills / deaths', 'Best streak', 'Headshots']);
  });

  it('does not repeat the last match when this one was left early, and shows the scoreboard instead', () => {
    const left = matchReport(load(played), load(played));
    const view = afterMatch(left, seen([seat('Matt', { me: true, kills: 3, deaths: 1, score: 300 }), seat('Reznov', { team: 2 })]), 'tdm');
    expect(view).toMatchObject({ title: 'Match over', rows: [], medals: [], highlights: [{ label: 'Score', value: '300' }, { label: 'Kills / deaths', value: '3 / 1' }] });
    expect(afterMatch(null, null)).toMatchObject({ title: 'Match over', highlights: [], rows: [], board: null });
  });

  it('does not repeat the last match when leaving this one counted as a loss', () => {
    const finished = load(played);
    const left = load({ ...played, losses: 1, kills: 60, deaths: 39 });
    const view = afterMatch(matchReport(finished, left), seen([seat('Matt', { me: true, kills: 3, deaths: 1, score: 300 }), seat('Reznov', { team: 2 })]), 'tdm');
    expect(view).toMatchObject({ title: 'Defeat', rows: [], highlights: [{ label: 'Score', value: '300' }, { label: 'Kills / deaths', value: '3 / 1' }] });
    expect(matchResult(finished, left, 'tdm')).toEqual({ result: 'lost', kills: 3, deaths: 1, extras: { streak: 0, xp: 0 } });
    expect(matchResult(finished, load({ ...played, losses: 1 }), 'tdm')).toMatchObject({ result: 'lost' });
  });

  it('gives no defeat when the host left, but keeps a result the game had already counted', () => {
    const finished = load(played);
    const left = load({ ...played, losses: 1, kills: 60, deaths: 39 });
    const board = seen([seat('Matt', { me: true, kills: 3, deaths: 1, score: 300 }), seat('Reznov', { team: 2 })]);
    expect(afterMatch(matchReport(finished, left, 'tdm', true), board, 'tdm', true)).toMatchObject({ title: 'Match over', note: expect.stringContaining('no result') });
    expect(matchResult(finished, left, 'tdm', true)).toEqual({ kills: 3, deaths: 1, extras: { streak: 0, xp: 0 } });
    expect(matchResult(load({ ...played, losses: 1 }), left, 'tdm', true)).not.toHaveProperty('result');
    const lost = matchReport(finished, load({ ...played, losses: 1, completed: played.completed + 1 }), 'tdm', true);
    expect(lost.result).toBe('lost');
    expect(afterMatch(lost, board, 'tdm', true)).not.toHaveProperty('note');
  });

  it('knows the wager modes, and someone who is on no team in a team mode', () => {
    const everyone = [seat('Matt', { me: true, team: 0, score: 500 }), seat('Woods', { team: 0, score: 900 })];
    expect(scoreboard(seen(everyone), 'gun')).toMatchObject({ news: 'You finished 2nd of 2', teams: [{ name: 'Gun Game' }] });
    expect(matchReport(before, load({ ...played, wins: 2 }), 'oic')).toMatchObject({ result: null, finished: true });
    const waiting = scoreboard(seen([seat('Matt', { me: true, team: 3 }), seat('Woods', { team: 1 }), seat('Reznov', { team: 2 })], { 1: 30, 2: 20 }), 'tdm');
    expect(waiting).toMatchObject({ news: '30 to 20', teams: [{ name: 'Team 1', ours: false }, { name: 'Team 2', ours: false }] });
  });

  it('shows each mode with its own columns, your team first and the best numbers marked', () => {
    const seats = [
      seat('Reznov', { team: 1, score: 900, kills: 9, extra: [0, 4] }),
      seat('Matt', { me: true, team: 2, score: 1200, kills: 7, deaths: 2, assists: 3, extra: [3, 1] }),
      seat('Woods', { team: 2, score: 1500, kills: 5, deaths: 4, extra: [1, 1] }),
    ];
    const dom = scoreboard(seen(seats, { 1: 1450, 2: 90 }), 'dom');
    expect([dom.news, dom.teams.map(({ note }) => note)]).toEqual(['90 to 1,450', ['90', '1,450']]);
    expect(dom.columns).toEqual(['Player', 'Score', 'Kills', 'Deaths', 'Captures', 'Defends']);
    expect(dom.teams.map(({ name, ours, players }) => [name, ours, players.map((player) => player.name)])).toEqual([['Your team', true, ['Woods', 'Matt']], ['Enemy team', false, ['Reznov']]]);
    expect(values(dom.teams[0].players[1])).toEqual(['1,200', '7', '2', '3', '1']);
    expect(dom.teams[0].players[1].cells.map((cell) => cell.best)).toEqual([false, false, false, true, false]);
    expect(values(scoreboard(seen(seats), 'tdm').teams[0].players[1])).toEqual(['1,200', '7', '2', '3.50', '3']);
  });

  it('ranks everyone in one list in Free-for-All', () => {
    const everyone = [seat('Matt', { me: true, team: 0, score: 500, kills: 5 }), seat('Woods', { team: 0, score: 900, kills: 9 })];
    const board = scoreboard(seen(everyone), 'dm');
    expect(board.news).toBe('You finished 2nd of 2');
    expect(board.teams).toHaveLength(1);
    expect(board.teams[0].players.map(({ name }) => name)).toEqual(['Woods', 'Matt']);
    const crowd = Array.from({ length: 12 }, (_, i) => seat(`p${i}`, { me: i === 10, team: 0, score: 1000 - i }));
    expect(scoreboard(seen(crowd), 'dm').news).toBe('You finished 11th of 12');
  });

  it("reads everyone's row from the running game", () => {
    const base = 0x82900000;
    const bytes = new Uint8Array(1 << 20);
    const view = new DataView(bytes.buffer);
    const whole = (address, value) => view.setInt32(address - base, value);
    const [client, snapshot] = [0x82970000, 0x82980000];
    const game = { _rex_bo1_guest_ptr: (address) => address - base };
    expect(readBoard(game, () => bytes)).toBeNull();
    whole(0x82964ea0, client);
    view.setUint32(0x82964ea0 - base, client);
    whole(client, 1);
    view.setUint32(client + 40 - base, snapshot);
    whole(snapshot + 9980, 2);
    [['Woods', [0, 1], [700, 7, 1, 3, 0, 7, 3, 2, 1]], ['Matt', [1, 2], [400, 4, 2, 5, 0, 4, 5, 0, 9]]].forEach(([name, head, numbers], i) => {
      const at = snapshot + 124672 + 216 * i;
      head.forEach((value, k) => whole(at + 4 * k, value));
      bytes.set([...name].map((letter) => letter.charCodeAt(0)), at + 64 - base);
      numbers.forEach((value, k) => whole(at + 176 + 4 * k, value));
    });
    whole(snapshot + 128656, 1200);
    whole(snapshot + 128660, 1400);
    expect(readBoard(game, () => bytes)).toEqual({ scores: { 1: 1400, 2: 1200 }, seats: [
      { me: false, name: 'Woods', team: 1, score: 700, kills: 7, assists: 1, deaths: 3, extra: [2, 1] },
      { me: true, name: 'Matt', team: 2, score: 400, kills: 4, assists: 2, deaths: 5, extra: [0, 9] },
    ] });
  });

  it('fills the shared panel, counts down, and starts early on Play now', () => {
    vi.useFakeTimers();
    const onLobby = vi.fn();
    const panel = createAfterPanel({ createPanel: createAfterMatch, signedIn: true, onLobby });
    const shown = document.querySelector('.cozy-after');
    const button = (name) => [...shown.querySelectorAll('button')].find((node) => node.textContent === name);
    panel.show(before, load(played), { seen: seen([seat('Matt', { me: true })]), saved: {}, gametype: 'tdm' });
    panel.open(30);
    expect(shown.dataset.result).toBe('won');
    expect(shown.textContent).toContain('Victory');
    expect(shown.querySelector('.bo1-medals').textContent).toBe('First BloodHeadshot ×5Share Package');
    expect(shown.textContent).toContain('Next match in 30 seconds');
    expect(panel.skipped()).toBe(false);
    button('Play now').click();
    expect(panel.skipped()).toBe(true);
    button('Change map or class').click();
    expect(onLobby).toHaveBeenCalled();
    panel.close();
    expect([shown.hidden, panel.skipped()]).toEqual([true, false]);
    panel.open(null);
    expect(shown.textContent).toContain('Waiting for the host');
    expect(button('Play now').hidden).toBe(true);
    expect(nextMatchNote({ map: 'mp_firingrange', gametype: 'dom' })).toBe('Next up: Firing Range · Domination');
    panel.nextMatch({ map: 'mp_firingrange', gametype: 'dom' });
    expect(shown.textContent).toContain('Next up: Firing Range · Domination');
    panel.close();
    expect(shown.querySelector('.bo1-next-match').hidden).toBe(true);
    vi.useRealTimers();
  });
});
