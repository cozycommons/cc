import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Bo1ZombiesOptions from './Bo1ZombiesOptions.jsx';

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); });

describe('Bo1ZombiesOptions', () => {
  it('hides itself on Dead Ops Arcade', () => {
    const { container } = render(<Bo1ZombiesOptions map="zombietron" />);
    expect(container.firstChild).toBeNull();
  });

  it('starts closed with only the six stock rules and calls onChange', () => {
    const onChange = vi.fn();
    const { container } = render(<Bo1ZombiesOptions map="zombie_theater" value={[]} onChange={onChange} />);
    expect(container.querySelector('details').open).toBe(false);
    expect(screen.getAllByRole('checkbox').map((el) => el.closest('label').textContent)).toEqual([
      'Start at round 5', 'Headshots only', 'No power-ups', 'Double points', 'One-hit down', 'Free doors',
    ]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Headshots only' }));
    expect(onChange).toHaveBeenLastCalledWith(['headshotsOnly']);
  });

  it('remembers rules in the browser, stays closed on reload, and resets to standard', () => {
    const first = render(<Bo1ZombiesOptions map="zombie_theater" />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Free doors' }));
    expect(screen.getByText('Custom rules · 1 on')).toBeTruthy();
    expect(screen.getByText(/do not count as best rounds/i)).toBeTruthy();
    first.unmount();

    const { container } = render(<Bo1ZombiesOptions map="zombie_theater" />);
    expect(container.querySelector('details').open).toBe(false);
    expect(screen.getByText('Custom rules · 1 on')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText('Custom rules')).toBeTruthy();
    expect(screen.queryByText(/do not count as best rounds/i)).toBeNull();
  });
});
