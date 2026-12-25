import React from 'react';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import SaveCarryOver, {rankCarryOverSources} from './SaveCarryOver.jsx';

const makeGame = (id, name, extra = {}) => ({
  id,
  name,
  platform: 'Game Boy Advance',
  cartridge_code: null,
  available: true,
  uploaded: true,
  saved_at: '2026-12-20T12:00:00+00:00',
  play_ms: 0,
  held: 0,
  ...extra,
});

describe('rankCarryOverSources', () => {
  it('filters to other games on the same platform that have a save', () => {
    const target = makeGame(10, 'Patch Quest v2', {saved_at: null});
    const games = [
      target,
      makeGame(1, 'Patch Quest v1', {saved_at: null}),
      makeGame(2, 'Patch Quest v1', {platform: 'Game Boy Color'}),
      makeGame(3, 'Other Quest'),
    ];
    expect(rankCarryOverSources(target, games).map(game => game.id)).toEqual([3]);
  });

  it('suggests the likely earlier version first by cartridge code, similar name, and recency', () => {
    const target = makeGame(10, 'Patch Quest (v4.2)', {cartridge_code: 'HB01', saved_at: null});
    const games = [
      target,
      makeGame(1, 'Space Maze', {cartridge_code: 'SP01', saved_at: '2026-12-23T12:00:00+00:00'}),
      makeGame(2, 'Patch Quest (v4.0)', {cartridge_code: 'HB01', saved_at: '2026-12-10T12:00:00+00:00'}),
      makeGame(3, 'Patch Quest (v4.1)', {cartridge_code: 'HB01', saved_at: '2026-12-22T12:00:00+00:00'}),
      makeGame(4, 'Renamed Hack', {cartridge_code: 'HB01', saved_at: '2026-12-24T12:00:00+00:00'}),
    ];
    const ranked = rankCarryOverSources(target, games);
    expect(ranked.map(game => [game.id, game.likely])).toEqual([
      [3, true],
      [2, true],
      [4, false],
      [1, false],
    ]);
  });

  it('lists the same cartridge code first without calling it an earlier version, since hacks of one game share it', () => {
    const renamed = makeGame(10, 'Totally New Title', {cartridge_code: 'HB99', saved_at: null});
    const byCode = rankCarryOverSources(renamed, [
      renamed,
      makeGame(1, 'Space Maze', {cartridge_code: 'SP01'}),
      makeGame(2, 'Original Title', {cartridge_code: 'HB99'}),
    ]);
    expect(byCode.map(game => [game.id, game.likely])).toEqual([[2, false], [1, false]]);

    const fridgeTarget = makeGame(11, 'Homebrew Adventure 1.2', {saved_at: null});
    const byName = rankCarryOverSources(fridgeTarget, [
      fridgeTarget,
      makeGame(1, 'Space Maze'),
      makeGame(2, 'Homebrew Adventure 1.1'),
    ]);
    expect(byName.map(game => [game.id, game.likely])).toEqual([[2, true], [1, false]]);
  });
});

describe('SaveCarryOver', () => {
  it('shows the plain warning, copies the chosen save, and reports errors cleanly', async () => {
    const target = makeGame(2, 'Patch Quest v2', {cartridge_code: 'HB01', saved_at: null});
    const old = makeGame(1, 'Patch Quest v1', {cartridge_code: 'HB01'});
    const other = makeGame(3, 'Space Maze', {cartridge_code: 'SP01'});
    const onCopied = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockRejectedValueOnce(new Error('Blank saves cannot be copied'))
      .mockResolvedValueOnce(Response.json({id: 50, current: true, copied: true}));

    render(<SaveCarryOver game={target} games={[target, other, old]} request={request} onCopied={onCopied} />);
    fireEvent.click(screen.getByRole('button', {name: "Continue Patch Quest v2 from another game's save"}));
    expect(screen.getByText(/usually works, but check the hack's notes/)).toBeTruthy();
    expect(screen.getByText(/old game's save is untouched/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', {name: 'Continue from this save'}));
    expect((await screen.findByRole('alert')).textContent).toBe('Blank saves cannot be copied');

    fireEvent.click(screen.getByRole('button', {name: 'Continue from this save'}));
    await waitFor(() => expect(onCopied).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenLastCalledWith('/games/2/saves/carry-over', {
      method: 'POST',
      json: {from_game_id: 1, current_save_id: 0},
    });
  });

  it('notes that an existing current save stays in history and reports when already identical', async () => {
    const target = makeGame(2, 'Patch Quest v2', {saved_at: '2026-12-23T12:00:00+00:00'});
    const old = makeGame(1, 'Patch Quest v1');
    const onCopied = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValueOnce(Response.json({id: 50, current: true, copied: false}));

    render(<SaveCarryOver game={target} games={[target, old]} request={request} onCopied={onCopied} defaultOpen />);
    expect(screen.getByText(/Patch Quest v2's current save stays in its history/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Continue from this save'}));
    expect(await screen.findByText('Patch Quest v2 now uses the same save as Patch Quest v1.')).toBeTruthy();
  });

  it('says so when a newer save arrived after the page loaded', async () => {
    const target = makeGame(2, 'Patch Quest v2', {current_save_id: 41, saved_at: '2026-12-23T12:00:00+00:00'});
    const request = vi.fn().mockResolvedValueOnce(Response.json({id: 50, current: false, copied: true}));

    render(<SaveCarryOver game={target} games={[target, makeGame(1, 'Patch Quest v1')]} request={request} onCopied={vi.fn()} defaultOpen />);
    fireEvent.click(screen.getByRole('button', {name: 'Continue from this save'}));
    expect(await screen.findByText(/Patch Quest v2 got a newer save while you were here, so that one is still current/)).toBeTruthy();
    expect(request.mock.calls[0][1].json).toEqual({from_game_id: 1, current_save_id: 41});
  });
});
