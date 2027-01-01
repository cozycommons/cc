import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';
import {
  computeFlowLayout,
  defineFixture,
  defineFlow,
  defineScreen,
  extendFixture,
  http,
  json,
} from '@cozy/canvas';
import {
  buildElementSelector,
  canElementScroll,
  createFixtureFetch,
  installFixtureClock,
  measureContentHeight,
} from '@cozy/canvas/runtime.js';
import CanvasEntry from './CanvasEntry.jsx';
import {
  DiceCanvasProject,
  PlayerProfileScreen,
  diceLiveTiedFixture,
  dicePlayerFixture,
} from '../dice/dice.canvas.js';
import PlayerProfile from '../dice/pages/PlayerProfile.jsx';

vi.mock('../contexts/SupabaseContext', () => ({ useSupabase: () => ({ supabase: null }) }));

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

  it('renders the Dice profile artboard with fixture-backed partner and rating data', async () => {
    const { fixture } = PlayerProfileScreen.states.default;
    vi.stubGlobal('fetch', createFixtureFetch(fixture));
    try {
      render(
        <MemoryRouter initialEntries={[PlayerProfileScreen.route]}>
          <Routes>
            <Route path="/dice/profile/:userId" element={<PlayerProfile auth={fixture.auth} />} />
          </Routes>
        </MemoryRouter>,
      );

      const partner = await screen.findByRole('link', { name: 'Best partner' });
      expect(partner).toHaveTextContent(/Bea · 9–3 together/);
      const progress = screen.getByLabelText('Rating progress');
      expect(within(progress).getByText('+14')).toBeInTheDocument();
      expect(screen.queryByText(/undefined/)).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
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

  it('pins Date.now() and new Date() with installFixtureClock while preserving native Date semantics', () => {
    const fakeGlobal = { Date };
    const restore = installFixtureClock('2026-12-24T19:02:38Z', fakeGlobal);
    try {
      const pinned = new fakeGlobal.Date();
      expect(pinned instanceof Date).toBe(true);
      expect(pinned instanceof fakeGlobal.Date).toBe(true);
      expect(Math.abs(pinned.getTime() - Date.parse('2026-12-24T19:02:38Z'))).toBeLessThan(1000);
      expect(Math.abs(fakeGlobal.Date.now() - Date.parse('2026-12-24T19:02:38Z'))).toBeLessThan(1000);
      expect(new fakeGlobal.Date('2025-01-01T00:00:00Z').toISOString()).toBe('2025-01-01T00:00:00.000Z');
      expect(fakeGlobal.Date.UTC(2026, 11, 24)).toBe(Date.UTC(2026, 11, 24));
      expect(typeof fakeGlobal.Date()).toBe('string');
    } finally {
      restore();
    }
    expect(fakeGlobal.Date).toBe(Date);
  });

  it('never collapses artboard height below viewport floor during Suspense or on viewport-locked shells', () => {
    document.body.innerHTML = '<div id="root"><p>Opening Dice…</p></div>';
    const root = document.getElementById('root');
    const p = root.firstElementChild;
    p.getBoundingClientRect = () => ({ top: 0, bottom: 24, height: 24, width: 390, left: 0, right: 390 });
    root.getBoundingClientRect = () => ({ top: 0, bottom: 24, height: 24, width: 390, left: 0, right: 390 });

    // Suspense fallback (~24px) must stay at the 844px device viewport floor, not 320px
    expect(measureContentHeight(document, window, 844)).toBe(844);

    // Tall multi-child root (Fragment) expands to full content height
    document.body.innerHTML = '<div id="root"><header>H</header><main>M</main></div>';
    const root2 = document.getElementById('root');
    root2.children[0].getBoundingClientRect = () => ({ top: 0, bottom: 56, height: 56, width: 390, left: 0, right: 390 });
    root2.children[1].getBoundingClientRect = () => ({ top: 56, bottom: 1320, height: 1264, width: 390, left: 0, right: 390 });
    root2.getBoundingClientRect = () => ({ top: 0, bottom: 1320, height: 1320, width: 390, left: 0, right: 390 });
    expect(measureContentHeight(document, window, 844)).toBe(1320);

    // Empty root skips reporting
    document.body.innerHTML = '<div id="root"></div>';
    expect(measureContentHeight(document, window, 844)).toBeNull();
  });

  it('keeps CanvasHost artboards at >= device viewport height and locks viewport-mode screens', () => {
    render(<CanvasEntry />);
    fireEvent.click(screen.getByRole('button', { name: /Live Referee Scoring/i }));

    const liveIframe = screen.getByTitle('Live Game (inProgress)');
    const lobbyIframe = screen.getByTitle('Live Lobby (activeGames)');
    expect(liveIframe.getAttribute('src')).toContain('__canvas_height_mode=viewport');
    expect(liveIframe.getAttribute('src')).toContain('__canvas_vh=844');
    expect(liveIframe.style.height).toBe('844px');
    expect(lobbyIframe.style.height).toBe('844px');

    const liveFrameId = new URL(liveIframe.getAttribute('src'), window.location.origin).searchParams.get('__canvas_frame');
    const lobbyFrameId = new URL(lobbyIframe.getAttribute('src'), window.location.origin).searchParams.get('__canvas_frame');

    act(() => {
      // A stale/Suspense 320px resize report must NEVER collapse either iframe below 844px
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'cozy-canvas:resize', frameId: lobbyFrameId, height: 320 },
      }));
      // A taller resize report expands a normal full-height screen...
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'cozy-canvas:resize', frameId: lobbyFrameId, height: 1180 },
      }));
      // ...but a viewport-locked screen stays locked at 844px
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'cozy-canvas:resize', frameId: liveFrameId, height: 1400 },
      }));
    });

    expect(lobbyIframe.style.height).toBe('1180px');
    expect(liveIframe.style.height).toBe('844px');
  });

  it('provides matching pulse odds, player stats, and pinned clock for Dice live fixtures', async () => {
    expect(dicePlayerFixture.now).toBeTruthy();
    expect(diceLiveTiedFixture.now).toBe(dicePlayerFixture.now);

    const fetchInProgress = createFixtureFetch(dicePlayerFixture);
    const match = await (await fetchInProgress('http://localhost:8000/dice/live/games/match-1')).json();
    const pulse = await (await fetchInProgress('http://localhost:8000/dice/live/games/match-1/pulse')).json();
    expect(pulse.match_version).toBe(match.version);
    expect(pulse.points.at(-1).team1_win_probability).toBeGreaterThan(0.5);
    expect(Object.keys(match.projection.player_stats)).toEqual(['u-jason', 'u-bea', 'u-jaycee', 'u-charlie']);
    expect(Object.keys(match.ui_hints.score_by_event_id).length).toBeGreaterThan(0);

    const fetchTied = createFixtureFetch(diceLiveTiedFixture);
    const tiedMatch = await (await fetchTied('http://localhost:8000/dice/live/games/match-1')).json();
    const tiedPulse = await (await fetchTied('http://localhost:8000/dice/live/games/match-1/pulse')).json();
    expect(tiedPulse.match_version).toBe(tiedMatch.version);
    expect(tiedPulse.points.at(-1).team1_win_probability).toBeCloseTo(0.51);
  });

  it('respects inner scrollable containers before forwarding wheel events to canvas pan', () => {
    document.body.innerHTML = '<div id="rail" style="overflow-x: auto"><span id="card">card</span></div>';
    const rail = document.getElementById('rail');
    const card = document.getElementById('card');
    Object.defineProperty(rail, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(rail, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(rail, 'scrollLeft', { value: 0, configurable: true });

    expect(canElementScroll(card, 20, 0, document, false)).toBe(true);
    expect(canElementScroll(card, -20, 0, document, false)).toBe(false);
    expect(canElementScroll(card, 0, 20, document, false)).toBe(false);
  });
});
