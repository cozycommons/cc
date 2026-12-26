import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Bo1ZombiesOptions from './Bo1ZombiesOptions.jsx';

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

  it('says how many rules are on while closed, and resets them', () => {
    const onChange = vi.fn();
    const { container } = render(<Bo1ZombiesOptions map="zombie_theater" value={['freeDoors']} onChange={onChange} />);
    expect(container.querySelector('details').open).toBe(false);
    expect(screen.getByText('Custom rules · 1 on')).toBeTruthy();
    expect(screen.getByText(/do not count as best rounds/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});
