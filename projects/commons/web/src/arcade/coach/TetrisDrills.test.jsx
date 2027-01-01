import React, {useState} from 'react';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import CoachPanel, {savedRank, saveRank} from './CoachPanel.jsx';
import {engineWorker} from './coach.fixture.js';
import {factRows, moveCells} from './coach-rules.js';
import {textContrasts} from './contrast.fixture.js';
import {DRILLS, startPosition} from './drills.js';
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
  // The Z two columns to the right hangs over the gap and leaves the slot.
  await key('ArrowRight', 'ArrowRight', 'Space');
  expect(screen.getByText(/^1 of 1 placements/)).toBeInTheDocument();
  expect(ghost()).toBe('0.45');
  expect(screen.getByText('Hold – · Next L I J O S · Hold first for the ghost')).toBeInTheDocument();
  await key('ArrowUp', 'Space');
  expect(screen.getByText(/^1 of 2 placements/)).toBeInTheDocument();
  expect(screen.getByText('Hold – · Next L I J O S · Hold first for the ghost')).toBeInTheDocument();
  expect(ghost()).toBe('0.75');
});

it('hides ghosts and moves on after a miss in test mode', async () => {
  const {press, key, ghost} = open();
  await press('Build a T slot');
  await press('Test mode (no ghosts)');
  expect(ghost()).toBeNull();
  await key('KeyZ', 'Space');
  expect(screen.getByText(/^0 of 1 placements/)).toBeInTheDocument();
  expect(screen.getByText(/Next L I J O S/)).toBeInTheDocument();
  expect(ghost()).toBeNull();
  // Still the same piece's turn, but the T is in hold now and the L is in play.
  await key('KeyC');
  expect(screen.getByText('Hold T · Next I J O S')).toBeInTheDocument();
  expect(screen.getByText(/^0 of 1 placements/)).toBeInTheDocument();
});

it('takes the ghost away with the piece it was for', async () => {
  const {press, key, ghost} = open();
  await press('Build a T slot');
  expect(ghost()).toBe('0.75');
  expect(screen.getByText('Hold – · Next T L I J O S')).toBeInTheDocument();
  await key('KeyC');
  expect(ghost()).toBeNull();
  expect(screen.getByText('Hold Z · Next L I J O S')).toBeInTheDocument();
});

it('keeps the ghost of a hold after the hold', async () => {
  const {press, key, ghost} = open('BA');
  await press('Open the garbage hole');
  expect(screen.getByText(/Hold first for the ghost/)).toBeInTheDocument();
  await key('KeyC');
  expect(ghost()).toBe('0.75');
  expect(screen.queryByText(/Hold first/)).toBeNull();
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

it('switches to League rules, turns by 180° and says what a lock did', async () => {
  const {press, key} = open('S');
  await press('Build a T slot');
  expect(screen.queryByRole('button', {name: 'Rotate 180°'})).toBeNull();
  await press('League S2');
  expect(screen.queryByRole('application')).toBeNull();
  expect(screen.queryByRole('button', {name: 'Build a T slot'})).toBeNull();
  await press('B2B Surge');
  expect(screen.getByText('B2B x4 · 4 lines stored for a Surge · 2 more on the way')).toBeInTheDocument();
  await key('Space');
  expect(screen.getByText('Your last lock: Surge 4 · Attack 4 · Sent 2 · Cancelled 2')).toBeInTheDocument();
  expect(screen.getByText(/^1 of 1 placements/)).toBeInTheDocument();
  await press('Friends');
  expect(screen.queryByText(/Surge/)).toBeNull();
  expect(screen.getByRole('button', {name: 'Build a T slot'})).toHaveAttribute('aria-pressed', 'false');
});

it.each([['the A key', ({key}) => key('KeyA')], ['the button', ({press}) => press('Rotate 180°')]])('reaches the half-turn slot with %s', async (_, half) => {
  const page = open('DC');
  await page.press('League S2');
  await page.press('180° turn');
  // The J goes down the open side standing up, and only fits the notch upside down.
  const {path} = await engineWorkerSearch('half-turn');
  const codes = {left: 'ArrowLeft', right: 'ArrowRight', soft_drop: 'ArrowDown', rotate_cw: 'ArrowUp', rotate_ccw: 'KeyZ', hold: 'KeyC', hard_drop: 'Space'};
  expect(path.filter(input => input === 'rotate180')).toHaveLength(1);
  for (const input of path) {
    if (input === 'rotate180') await half(page);
    else await page.key(codes[input]);
  }
  expect(screen.getByText(/^1 of 1 placements/)).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('This is the best move the search found.');
}, 20000);

async function engineWorkerSearch(id) {
  const state = startPosition(DRILLS.find(drill => drill.id === id));
  const {moves: [{placement}]} = await createCoachClient(engineWorker()).search({state, top: 1});
  return placement;
}

it('names the broken chain even when a lost Quad is the main reason', async () => {
  const {press, key} = open('S');
  await press('Keep back-to-back');
  // The J upside down in the last three columns clears a Double and fills the well.
  await key('ArrowUp', 'ArrowUp', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'Space');
  const said = [...screen.getByRole('status').children].map(({textContent}) => textContent);
  expect(said).toEqual([expect.stringMatching(/leads to a Quad 1 piece later/), expect.stringMatching(/^Your move breaks your back-to-back chain/)]);
  expect(screen.getByText(/^0 of 1 placements/)).toBeInTheDocument();
});

it('takes the keyboard as soon as a drill starts', async () => {
  const {press} = open('S');
  for (const name of ['Build a T slot', 'Test mode (no ghosts)', 'Keep back-to-back']) {
    screen.getByRole('button', {name}).focus();
    await press(name);
    expect(screen.getByRole('application')).toHaveFocus();
  }
  expect(screen.getByText('Hold – · Next I Z T L O S · Back-to-back is alive')).toBeInTheDocument();
});

it('starts a new worker for the next drill after a crash', async () => {
  const workers = [];
  const connect = () => {
    workers.push(engineWorker());
    return createCoachClient(workers.at(-1));
  };
  render(<TetrisDrills rank="S" onRank={() => {}} connect={connect} />);
  const start = async () => {
    fireEvent.click(screen.getByRole('button', {name: 'Build a T slot'}));
    await act(() => workers.at(-1).idle());
  };
  await start();
  await act(async () => {
    workers[0].onerror();
    fireEvent.keyDown(screen.getByRole('application'), {code: 'Space'});
  });
  expect(screen.getByText('Drills are unavailable in this browser.')).toBeInTheDocument();
  await start();
  expect(workers).toHaveLength(2);
  expect(screen.queryByText('Drills are unavailable in this browser.')).toBeNull();
  fireEvent.keyDown(screen.getByRole('application'), {code: 'Space'});
  for (let i = 0; i < 2; i++) await act(() => workers[1].idle());
  expect(screen.getByText(/of 1 placements/)).toBeInTheDocument();
});

it('starts a new worker at once if the old one crashed while nobody was playing', async () => {
  const workers = [];
  const connect = () => {
    workers.push(Object.assign(engineWorker(), {terminate: vi.fn()}));
    return createCoachClient(workers.at(-1));
  };
  render(<TetrisDrills rank="S" onRank={() => {}} connect={connect} />);
  const start = async () => {
    fireEvent.click(screen.getByRole('button', {name: 'Build a T slot'}));
    await act(() => workers.at(-1).idle());
  };
  await start();
  workers[0].onerror();
  await start();
  expect(workers).toHaveLength(2);
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(screen.queryByText('Drills are unavailable in this browser.')).toBeNull();
  expect(document.querySelector('[data-kind=piece]')).not.toBeNull();
});

it('stays on the page when the worker dies between drawing a new position and asking for its ghost', async () => {
  // `act` runs effects right after drawing, which hides the gap, so React has to schedule them itself.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  const workers = [];
  let dying = false;
  const connect = () => {
    const worker = engineWorker(), {postMessage} = worker;
    // The next piece's pose is still out when the worker dies.
    worker.postMessage = message => {if (!dying || message.request.inputs?.length !== 0) postMessage(message);};
    workers.push(worker);
    return createCoachClient(worker);
  };
  const crashed = vi.fn(event => event.preventDefault());
  window.addEventListener('error', crashed);
  const watcher = new MutationObserver(() => {
    if (!screen.queryByText(/Next L I J O S/)) return;
    watcher.disconnect();
    workers[0].onerror();
  });
  try {
    const {container} = render(<TetrisDrills rank="S" onRank={() => {}} connect={connect} />);
    const piece = () => vi.waitFor(() => expect(container.querySelector('[data-kind=piece]')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', {name: 'Build a T slot'}));
    await piece();
    fireEvent.click(screen.getByRole('button', {name: 'Test mode (no ghosts)'}));
    await piece();
    await workers[0].idle();
    dying = true;
    watcher.observe(container, {childList: true, characterData: true, subtree: true});
    fireEvent.keyDown(screen.getByRole('application'), {code: 'Space'});
    await vi.waitFor(() => expect(container.textContent).not.toMatch(/Next T L I J O S/));
    await new Promise(done => setTimeout(done, 50));
    expect(crashed.mock.calls.map(([{message}]) => message)).toEqual([]);
    expect(screen.getByRole('region', {name: 'Drills'})).toBeInTheDocument();
    expect(screen.getByText('Drills are unavailable in this browser.')).toBeInTheDocument();
    dying = false;
    fireEvent.click(screen.getByRole('button', {name: 'Build a T slot'}));
    await piece();
    expect(workers).toHaveLength(2);
    expect(screen.queryByText('Drills are unavailable in this browser.')).toBeNull();
  } finally {
    watcher.disconnect();
    window.removeEventListener('error', crashed);
    vi.unstubAllGlobals();
  }
});

it('ignores the 180° key under Friends rules', async () => {
  const {press, key} = open();
  await press('Build a T slot');
  const cells = () => document.querySelector('[data-kind=piece]').innerHTML;
  const before = cells();
  await key('KeyA');
  expect(cells()).toBe(before);
  await key('ArrowUp');
  expect(cells()).not.toBe(before);
});

it('forgets a drop whose judgment arrives after the rules changed', async () => {
  const {client, held} = heldJudgments();
  const {press, key} = open('S', {client});
  await press('Build a T slot');
  await key('Space');
  await vi.waitFor(() => expect(held).toHaveLength(1));
  await press('League S2');
  await act(async () => held[0].resolve());
  expect(screen.queryByRole('application')).toBeNull();
  await press('All-Mini+');
  expect(screen.queryByText(/placements were as good/)).toBeNull();
});

it('hands the piece back when the engine fails on a drop', async () => {
  const client = createCoachClient(engineWorker());
  const {play} = client;
  let fail = true;
  client.play = request => {
    if (!fail || request.inputs.at(-1) !== 'hard_drop') return play(request);
    fail = false;
    return Promise.reject(Object.assign(new Error(), {code: 'EngineFailure'}));
  };
  const {press, key} = open('S', {client});
  await press('Build a T slot');
  await key('Space');
  expect(screen.queryByText(/placements were as good/)).toBeNull();
  await key('Space');
  await vi.waitFor(() => expect(screen.getByText(/of 1 placements/)).toBeInTheDocument());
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

  await press('League S2');
  await press('S');
  await press('B2B Surge');
  await key('Space');
  const league = textContrasts(screen.getByRole('region', {name: 'Drills'}));
  for (const text of ['League S2', 'TETRA LEAGUE Season 2 rules, for these drills only.', '180°', 'Your last lock: Surge 4 · Attack 4 · Sent 2 · Cancelled 2']) {
    expect(league.map(each => each.text)).toContain(text);
  }
  expect(league.filter(({ratio}) => !(ratio >= 7))).toEqual([]);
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
  expect(screen.getByRole('heading', {name: `Piece 3 of 3 Blunder, ${(report.estimated_advantage.score_delta / 100).toFixed(1)} lines behind`})).toBeInTheDocument();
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

it('keeps the drill when its own rank or rules are picked again', async () => {
  const {press, key} = open();
  await press('Build a T slot');
  await key('Space');
  await press('S');
  await press('Friends');
  expect(screen.getByRole('application')).toBeInTheDocument();
  expect(screen.getByText(/of 1 placements/)).toBeInTheDocument();
});

it('leaves the keyboard on the board when a move button is clicked', async () => {
  const {press} = open();
  await press('Build a T slot');
  for (const name of ['Left', 'Rotate right', 'Drop']) {
    expect(fireEvent.mouseDown(screen.getByRole('button', {name}))).toBe(false);
  }
});

/** Every piece of a test ends where it spawned, so the drill ends one way or the other. */
async function finish(page, name, place = () => page.press('Drop')) {
  await page.press(name);
  await page.press('Test mode (no ghosts)');
  for (let drop = 0; drop < 12 && !screen.queryByRole('button', {name: 'Again'}); drop++) await place();
  expect(screen.getByRole('button', {name: 'Again'})).toBeInTheDocument();
}

it('says that a drill is over and does not lose the keyboard with the Drop button', async () => {
  const page = open('DC');
  let live;
  await finish(page, 'Keep it flat', () => {
    screen.getByRole('button', {name: 'Drop'}).focus();
    live ??= screen.getByRole('application').parentElement.querySelector(':scope > [aria-live]');
    return page.press('Drop');
  });
  expect(live).toHaveTextContent(/^Drill finished\.\d of 7 placements/);
  expect(screen.getByRole('application')).toHaveFocus();
  await page.press('Again');
  expect(screen.queryByText('Drill finished.')).toBeNull();
}, 20000);

it('says when a drill was lost', async () => {
  const page = open('SSU');
  await finish(page, 'Survive the attack');
  expect(screen.getByText('You topped out.')).toBeInTheDocument();
  expect(screen.queryByText('Drill finished.')).toBeNull();
}, 20000);

it('announces that drills stopped and how to go on', () => {
  render(<TetrisDrills rank="DC" onRank={() => {}} connect={() => {throw new Error('no workers');}} />);
  fireEvent.click(screen.getByRole('button', {name: 'Keep it flat'}));
  expect(screen.getByRole('alert')).toHaveTextContent(/unavailable in this browser\..*Choose a drill to try again\./);
});
