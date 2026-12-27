import React, {useState} from 'react';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import CoachPanel, {savedRank, saveRank} from './CoachPanel.jsx';
import {engineWorker} from './coach.fixture.js';
import {factRows, moveCells} from './coach-rules.js';
import {textContrasts} from './contrast.fixture.js';
import TetrisDrills from './TetrisDrills.jsx';
import {createCoachClient} from './wasm-coach.js';

afterEach(() => {cleanup(); localStorage.clear();});

function open(rank = 'S', {client, wrapper} = {}) {
  const worker = engineWorker();
  function Page() {
    const [chosen, setChosen] = useState(rank);
    return <TetrisDrills rank={chosen} onRank={setChosen} connect={() => client ?? createCoachClient(worker)} />;
  }
  const {container} = render(<Page />, {wrapper});
  // A lock's answer makes the page ask for the next ghost, so wait for both.
  const settle = async () => {for (let i = 0; i < 2; i++) await act(() => worker.idle());};
  const press = async name => {
    fireEvent.click(screen.getByRole('button', {name}));
    await settle();
  };
  const key = async (...codes) => {
    for (const code of codes) fireEvent.keyDown(screen.getByRole('application'), {code});
    await settle();
  };
  return {press, key, ghost: () => container.querySelector('[data-kind=ghost]')?.getAttribute('opacity') ?? null};
}

it('fades the ghost while the player is right, and repeats a missed piece', async () => {
  const {press, key, ghost} = open();
  await press('Build a T slot');
  expect(ghost()).toBe('0.75');
  // The J upside down on the left leaves the slot.
  await key('ArrowUp', 'ArrowUp', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'Space');
  expect(screen.getByText(/^1 of 1 placements/)).toBeInTheDocument();
  expect(ghost()).toBe('0.45');
  expect(screen.getByText('Hold – · Next T S O Z I')).toBeInTheDocument();
  await key('ArrowUp', 'Space');
  expect(screen.getByText(/^1 of 2 placements/)).toBeInTheDocument();
  expect(screen.getByText('Hold – · Next T S O Z I')).toBeInTheDocument();
  expect(ghost()).toBe('0.75');
});

it('hides ghosts and moves on after a miss in test mode', async () => {
  const {press, key, ghost} = open();
  await press('Build a T slot');
  await press('Test mode (no ghosts)');
  expect(ghost()).toBeNull();
  await key('KeyZ', 'Space');
  expect(screen.getByText(/^0 of 1 placements/)).toBeInTheDocument();
  expect(screen.getByText(/Next T S O Z I/)).toBeInTheDocument();
  expect(ghost()).toBeNull();
  await key('KeyC');
  expect(screen.getByText(/Next T S O Z I/)).toBeInTheDocument();
});

it('offers the drills of the chosen rank and says when the coach cannot start', async () => {
  const {press} = open('DC');
  expect(screen.getByRole('button', {name: 'Keep it flat'})).toBeInTheDocument();
  await press('SS–U');
  expect(screen.queryByRole('button', {name: 'Keep it flat'})).toBeNull();
  expect(screen.getByRole('button', {name: 'Dig the cheese'})).toBeInTheDocument();
  cleanup();
  render(<TetrisDrills rank="DC" onRank={() => {}} connect={() => {throw new Error('no workers');}} />);
  fireEvent.click(screen.getByRole('button', {name: 'Keep it flat'}));
  expect(screen.getByText('Drills are unavailable in this browser.')).toBeInTheDocument();
});

/** The real engine, but each judgment waits in `held` until the test lets it go. */
function heldJudgments() {
  const client = createCoachClient(engineWorker());
  const held = [];
  return {held, client: {...client, explainMove: async (...request) => {
    const report = await client.explainMove(...request);
    await new Promise((resolve, reject) => held.push({resolve, reject}));
    return report;
  }}};
}

it.each([
  ['resolves', answer => answer.resolve()],
  ['fails', answer => answer.reject(Object.assign(new Error(), {code: 'Unavailable'}))],
])('forgets a drop whose judgment %s after the rank changed', async (_, settle) => {
  const {client, held} = heldJudgments();
  const {press, key} = open('S', {client});
  await press('Build a T slot');
  await key('Space');
  await vi.waitFor(() => expect(held).toHaveLength(1));
  await press('D–C');
  await act(async () => settle(held[0]));
  expect(screen.getByRole('button', {name: 'Keep it flat'})).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByRole('application')).toBeNull();
  expect(screen.queryByText('Drills are unavailable in this browser.')).toBeNull();
  await press('Keep it flat');
  expect(screen.queryByText(/placements were as good/)).toBeNull();
});

it('keeps the board locked for a new drop when an old judgment arrives', async () => {
  const {client, held} = heldJudgments();
  const {press, key} = open('S', {client});
  await press('Build a T slot');
  await key('Space');
  await vi.waitFor(() => expect(held).toHaveLength(1));
  await press('Build a T slot');
  await key('Space');
  await vi.waitFor(() => expect(held).toHaveLength(2));
  await act(async () => held[0].resolve());
  await key('Space');
  await act(() => new Promise(done => setTimeout(done, 50)));
  expect(held).toHaveLength(2);
  await act(async () => held[1].resolve());
  expect(screen.getByText(/of 1 placements/)).toBeInTheDocument();
});

it.each(['light', 'dark'])('keeps every line of a drill readable on the %s portal', async theme => {
  const Portal = ({children}) => <main className="arcade" data-portal data-theme={theme} data-game="practice">
    <div className="arcade-portal"><section className="portal-panel"><div className="portal-play">{children}</div></section></div>
  </main>;
  const {press, key} = open('BA', {wrapper: Portal});
  await press('Clean downstack');
  await key('Space');
  const texts = textContrasts(screen.getByRole('region', {name: 'Drills'}));
  for (const text of ['Drills', 'Digging down to garbage holes', 'Clean downstack', 'Drop']) {
    expect(texts.map(each => each.text)).toContain(text);
  }
  expect(texts.some(({text}) => /^Hold .* Next/.test(text))).toBe(true);
  expect(texts.some(({text}) => /of 1 placements/.test(text))).toBe(true);
  expect(texts.filter(({ratio}) => !(ratio >= 7))).toEqual([]);
});

it('shows both moves of a costly moment with the replayed facts', async () => {
  const client = createCoachClient(engineWorker());
  const state = {ruleset: 'tetris_friends', board: ['####......', '###...####', '####.#####'], active: 'T', hold: null, queue: ['O', 'S', 'Z']};
  const played = {piece: 'T', rotation: 'north', x: 7, y: 2, hold: false};
  const panel = async rank => {
    const report = await client.explainMove({state, played, rank, preset: 'deep'});
    cleanup();
    render(<CoachPanel rank={rank} finished view={{review: [{number: 3, state, played, report}], locks: 9, hint: null, guide: null}} />);
    return report;
  };
  const report = await panel('S');
  expect(screen.getByRole('heading', {name: `Piece 3 ${(report.estimated_advantage.score_delta / 100).toFixed(1)} lines behind`})).toBeInTheDocument();
  const {played: yours, best} = factRows(report).find(({kind}) => kind === 'lines_sent');
  expect([yours, best]).toEqual([0, 4]);
  expect(screen.getByRole('row', {name: 'Lines sent 0 4'})).toBeInTheDocument();
  expect(moveCells(report.best_line[0].choice)).toContainEqual([4, 0]);
  await panel('DC');
  expect(screen.getByRole('region', {name: 'Practice coach'}).textContent).not.toMatch(/t.?spin/i);
});

it('remembers the rank and starts at B–A', () => {
  expect(savedRank()).toBe('BA');
  saveRank('SSU');
  expect(savedRank()).toBe('SSU');
  localStorage.setItem('arcade.coach.rank', 'constructor');
  expect(savedRank()).toBe('BA');
});
