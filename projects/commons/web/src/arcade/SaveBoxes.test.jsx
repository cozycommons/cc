import React from 'react';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import SaveBoxes from './SaveBoxes.jsx';
import {buildSyntheticSave} from './gen3Save.fixture.js';

const GAME = {id: 7, name: 'Radical Red'};
const TIME = 'Dec 22, 2026, 6:00 PM';

function makeSave(overrides = {}) {
  return {
    id: 2,
    bytes: 131072,
    save_count: 5,
    info: {trainer: 'Red', play_seconds: 3600},
    source: 'device',
    held: false,
    current: true,
    created_at: '2026-12-22T18:00:00+00:00',
    ...overrides,
  };
}

function binaryResponse(bytes) {
  return {
    ok: true,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

describe('SaveBoxes', () => {
  it('shows the Pokemon button only for readable saves and does not fetch until opened', () => {
    const request = vi.fn();
    const {rerender} = render(<SaveBoxes game={GAME} save={makeSave({save_count: null, info: {}})} request={request} time={TIME} />);
    expect(screen.queryByRole('button', {name: /Pokemon/})).toBeNull();

    rerender(<SaveBoxes game={GAME} save={makeSave({info: {blank: true}})} request={request} time={TIME} />);
    expect(screen.queryByRole('button', {name: /Pokemon/})).toBeNull();

    rerender(<SaveBoxes game={GAME} save={makeSave({bytes: 32768})} request={request} time={TIME} />);
    expect(screen.queryByRole('button', {name: /Pokemon/})).toBeNull();

    rerender(<SaveBoxes game={GAME} save={makeSave()} request={request} time={TIME} />);
    expect(screen.getByRole('button', {name: `Pokemon in the save from ${TIME}`})).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });

  it('opens a CFRU save, shows party and boxes, and answers "where is my Gengar" with box, row and slot', async () => {
    const bytes = buildSyntheticSave({
      layout: 'cfru',
      slot0: {
        counter: 12,
        trainer: {name: 'Red', gender: 0, trainerId: 100, secretId: 200, hours: 5, minutes: 0, seconds: 0},
        party: [
          {speciesId: 6, nickname: 'Blaze', level: 58, heldItemId: 200},
          {speciesId: 1999, nickname: 'UnknownMon', level: 30},
        ],
        boxes: [
          {box: 1, slot: 1, speciesId: 777, nickname: 'Petal', level: 22},
          {box: 3, slot: 10, speciesId: 94, nickname: 'Spooky', level: 54, heldItemId: 196},
          {box: 4, slot: 1, speciesId: 1, nickname: 'Broken', level: 10, badEgg: true},
        ],
      },
    });
    const request = vi.fn(async () => binaryResponse(bytes));

    render(<SaveBoxes game={GAME} save={makeSave()} request={request} time={TIME} />);
    fireEvent.click(screen.getByRole('button', {name: `Pokemon in the save from ${TIME}`}));

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText('Charizard')).toBeTruthy());
    expect(request).toHaveBeenCalledWith('/games/7/saves/2/file');
    expect(within(dialog).getByText('Species 1999')).toBeTruthy();

    const search = within(dialog).getByLabelText('Find a Pokemon');
    fireEvent.change(search, {target: {value: 'where is my Gengar?'}});
    expect(await within(dialog).findByText('Box 3, row 2, slot 4')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', {name: /Gengar.*Box 3, row 2, slot 4/}));
    expect(within(dialog).getByRole('heading', {name: 'Box 3'})).toBeTruthy();
    expect(within(dialog).getByLabelText('Selected Pokemon details').textContent).toContain('Box 3, row 2, slot 4');

    fireEvent.change(search, {target: {value: 'flabebe'}});
    expect(await within(dialog).findByText('Box 1, row 1, slot 1')).toBeTruthy();

    fireEvent.change(search, {target: {value: 'Spooky'}});
    expect(await within(within(dialog).getByRole('status')).findByText('Box 3, row 2, slot 4')).toBeTruthy();

    fireEvent.change(search, {target: {value: ''}});
    fireEvent.click(within(dialog).getByRole('button', {name: 'Box 2, 0 Pokemon'}));
    expect(within(dialog).getByText('Box 2 is empty.')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', {name: 'Box 4, 1 Pokemon'}));
    expect(within(dialog).getByText('Damaged Pokemon')).toBeTruthy();
  });

  it('shows a clear message when a save cannot be parsed', async () => {
    const request = vi.fn(async () => binaryResponse(new Uint8Array(128 * 1024)));
    render(<SaveBoxes game={GAME} save={makeSave()} request={request} time={TIME} />);
    fireEvent.click(screen.getByRole('button', {name: `Pokemon in the save from ${TIME}`}));
    expect(await screen.findByText('Cannot read this save.')).toBeTruthy();
  });
});
