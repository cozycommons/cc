import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import MechanicsCard from './MechanicsCard.jsx';

const mechanics = {
  metrics: [
    { key: 'h', label: 'Crosshair off sideways at first sight', unit: '°', better: 'lower', domain: [0, 25], you: 6.71, lobby: [1.44, 4.35, 13.17], n: 25, lobby_n: 257, p: 0.069, evidence: 'leaning' },
    { key: 'react', label: 'First sight to first shot', unit: 'ms', better: 'lower', domain: [0, 800], you: 411, lobby: [280, 371, 550], n: 21, lobby_n: 200, p: null, evidence: 'early call' },
  ],
  rates: [
    { key: 'head_height', label: 'Crosshair at head height when they appear', you: [4, 9], lobby: [80, 130], p: 0.3, evidence: 'early call' },
  ],
  duels: { you: [13, 25], lobby: [135, 257], p: 1, evidence: 'early call' },
  movement: { you: { run: 0.41, walk: 0.28, still: 0.31 }, lobby: { run: 0.34, walk: 0.34, still: 0.32 } },
};

describe('MechanicsCard', () => {
  it('shows each metric against the lobby with its evidence label', () => {
    render(<MechanicsCard mechanics={mechanics} />);
    expect(screen.getByText(/duels won 13\/25 vs 53%/)).toBeTruthy();
    expect(screen.getByText('Crosshair off sideways at first sight')).toBeTruthy();
    expect(screen.getByText('6.71°')).toBeTruthy();
    expect(screen.getByText('411 ms')).toBeTruthy();
    expect(screen.getByText('p = –')).toBeTruthy();
    expect(screen.getByText(/you 41% \/ 28% \/ 31%/)).toBeTruthy();
    expect(screen.getByText('Crosshair at head height when they appear')).toBeTruthy();
    expect(screen.getByText('4/9 (44%)')).toBeTruthy();
    expect(screen.getByText(/lobby 62%/)).toBeTruthy();
  });

  it('renders nothing without mechanics', () => {
    const { container } = render(<MechanicsCard mechanics={undefined} />);
    expect(container.innerHTML).toBe('');
  });

  it('supports defaultOpen and exposes img role on metric strips', () => {
    const { container } = render(<MechanicsCard mechanics={mechanics} defaultOpen />);
    expect(container.querySelector('details')?.open).toBe(true);
    expect(screen.getAllByRole('img').length).toBe(3);
  });
});
