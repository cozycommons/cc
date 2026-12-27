import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import {
  computeFlowLayout,
  defineFixture,
  defineFlow,
  defineScreen,
  extendFixture,
  http,
  json,
} from '@cozy/canvas';
import { buildElementSelector, createFixtureFetch } from '@cozy/canvas/runtime.js';
import CanvasEntry from './CanvasEntry.jsx';
import { DiceCanvasProject, dicePlayerFixture } from '../dice/dice.canvas.js';

describe('@cozy/canvas SDK & Dice pilot', () => {
  it('matches HTTP fixture handlers and lets extended fixtures override base handlers', async () => {
    const base = defineFixture('test.base', {
      auth: { userId: 'u1' },
      handlers: [
        http.get('*/dice/games', () => json([{ id: 'g1' }])),
        http.get('*/dice/games/:id', ({ params }) => json({ id: params.id })),
      ],
    });
    const empty = extendFixture(base, 'test.empty', {
      handlers: [http.get('*/dice/games', () => json([]))],
    });

    const fetchBase = createFixtureFetch(base);
    const fetchEmpty = createFixtureFetch(empty);

    expect(await (await fetchBase('http://localhost:8000/dice/games?limit=5')).json()).toEqual([{ id: 'g1' }]);
    expect(await (await fetchEmpty('http://localhost:8000/dice/games?limit=5')).json()).toEqual([]);
    expect(await (await fetchEmpty('http://localhost:8000/dice/games/match-42')).json()).toEqual({ id: 'match-42' });
  });

  it('lays out primary steps left-to-right and branch states stacked underneath', () => {
    const s1 = defineScreen('test.lobby', { route: '/dice/live' });
    const s2 = defineScreen('test.game', {
      route: '/dice/live/1',
      states: { active: {}, sheet: {}, done: {} },
    });
    const flow = defineFlow('test.live', {
      steps: [
        { id: 'lobby', screen: s1, state: 'default', next: 'active' },
        {
          id: 'active',
          screen: s2,
          state: 'active',
          transitions: [
            { label: 'Sheet', to: 'sheet', kind: 'branch' },
            { label: 'Finish', to: 'done' },
          ],
        },
        { id: 'sheet', screen: s2, state: 'sheet' },
        { id: 'done', screen: s2, state: 'done' },
      ],
    });

    const layout = computeFlowLayout(flow, { frameWidth: 390 });
    const byId = Object.fromEntries(layout.nodes.map((n) => [n.id, n]));
    expect(byId.lobby).toMatchObject({ col: 0, row: 0 });
    expect(byId.active).toMatchObject({ col: 1, row: 0 });
    expect(byId.sheet).toMatchObject({ col: 1, row: 1 });
    expect(byId.done).toMatchObject({ col: 2, row: 0 });
  });

  it('serves Dice pilot fixture endpoints and renders the CanvasHost flows', async () => {
    const mockFetch = createFixtureFetch(dicePlayerFixture);
    const games = await (await mockFetch('http://localhost:8000/dice/games?limit=5')).json();
    expect(games.length).toBeGreaterThan(0);

    render(<CanvasEntry />);
    expect(screen.getByText('Cozy Canvas')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Discovery & Standings' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Canvas tools' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Notes (0)' }));
    expect(screen.getByText(/Press/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All flows (3)' }));
    expect(screen.getByRole('heading', { name: 'Live Referee Scoring' })).toBeInTheDocument();
    expect(screen.getByText('PLANNED SCREEN')).toBeInTheDocument();
    expect(DiceCanvasProject.flows).toHaveLength(3);
  });

  it('loads every Workout artboard from the same-origin synthetic preview', () => {
    render(<CanvasEntry />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), { target: { value: 'workout' } });
    expect(screen.getByRole('heading', { name: 'Workout Navigation' })).toBeInTheDocument();
    for (const state of ['builder', 'library', 'calendar', 'profile', 'signedOut']) {
      const frame = screen.getByTitle(`Workout (${state})`);
      const src = new URL(frame.src);
      expect(src.origin).toBe(window.location.origin);
      expect(src.pathname).toBe('/workout-canvas.html');
      expect(src.searchParams.get('__canvas_state')).toBe(state);
      expect(src.searchParams.get('__canvas_fixture')).toBe(state === 'signedOut' ? 'workout.signed-out' : 'workout.signed-in');
    }
  });

  it('builds stable DOM selectors for element-anchored notes', () => {
    document.body.innerHTML = '<main><section><button data-testid="live-stats">Stats</button></section></main>';
    const btn = document.querySelector('button');
    expect(buildElementSelector(btn)).toBe('[data-testid="live-stats"]');
  });
});
