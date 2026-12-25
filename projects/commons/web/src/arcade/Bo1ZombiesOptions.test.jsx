import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Bo1ZombiesOptions from './Bo1ZombiesOptions.jsx';
import { DEFAULT_ZOMBIES_OPTIONS } from '../../../backend/arcade/bo1_web/zombies-options.mjs';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('Bo1ZombiesOptions', () => {
  it('hides itself on Dead Ops Arcade', () => {
    const { container } = render(<Bo1ZombiesOptions map="zombietron" />);
    expect(container.firstChild).toBeNull();
  });

  it('lets a host pick stock custom options and notifies best-round exclusion', () => {
    const onChange = vi.fn();
    render(<Bo1ZombiesOptions map="zombie_theater" value={DEFAULT_ZOMBIES_OPTIONS} onChange={onChange} />);

    expect(screen.getByText('Custom rules')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Start round'), { target: { value: '5' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ startRound: 5 }));

    fireEvent.click(screen.getByRole('checkbox', { name: 'Headshots only' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ headshotsOnly: true }));
  });

  it('shows active count, unranked note, and resets to standard in uncontrolled mode', () => {
    render(<Bo1ZombiesOptions map="zombie_theater" />);

    fireEvent.click(screen.getByRole('checkbox', { name: 'No power-ups' }));
    expect(screen.getByText('Custom rules · 1 active')).toBeTruthy();
    expect(screen.getByText(/do not count as best rounds/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText('Custom rules')).toBeTruthy();
    expect(screen.queryByText(/do not count as best rounds/i)).toBeNull();
  });

  it('exposes rounds 10 and 20 only when patched is enabled', () => {
    const { rerender } = render(<Bo1ZombiesOptions map="zombie_theater" value={DEFAULT_ZOMBIES_OPTIONS} />);
    expect(screen.queryByRole('option', { name: 'Round 10' })).toBeNull();

    rerender(<Bo1ZombiesOptions map="zombie_theater" value={DEFAULT_ZOMBIES_OPTIONS} patched />);
    expect(screen.getByRole('option', { name: 'Round 10' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Round 20' })).toBeTruthy();
  });
});
