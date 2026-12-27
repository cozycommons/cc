import { ORDER } from './replay-layers.js';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import * as THREE from 'three';

const mockCoachFetch = vi.fn();
vi.mock('./coachBridge.js', () => ({
  coachFetch: (...args) => mockCoachFetch(...args),
}));

import { createFlashLab, holdsLine, lineupFeel } from './flash-lab.js';

function createLabHarness({ choosingSpot, onSnapshot } = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(70, 1, 0.1, 1000);
  const panel = document.createElement('div');
  const compareBar = document.createElement('div');
  const btnToggle = document.createElement('button');
  document.body.append(panel, compareBar, btnToggle);
  const onSeek = vi.fn();
  const onTeleportCamera = vi.fn();
  const onLookFromEye = vi.fn();
  const lab = createFlashLab({
    scene,
    camera,
    _controls: null,
    W: (x, y, z) => new THREE.Vector3(x / 100, z / 100, y / 100),
    dir: () => new THREE.Vector3(1, 0, 0),
    unitsPerMetre: 100,
    panel,
    compareBar,
    btnToggle,
    matchId: 'match-1',
    choosingSpot,
    onSeek,
    onTeleportCamera,
    onLookFromEye,
    onOrbitPoint: vi.fn(),
    onReturnEyes: vi.fn(),
    onGetPlayerEye: () => ({ x: 0, y: 0, z: 160, yaw: 0, pitch: 0 }),
    onToggleOpen: vi.fn(),
    onInspectChange: vi.fn(),
    onFlashesLoaded: vi.fn(),
    onInvalidate: vi.fn(),
    onSnapshot,
    enabled: true,
  });
  return { lab, scene, panel, camera, onSeek, onTeleportCamera, onLookFromEye };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('flash-lab async safety & auto-throw', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    mockCoachFetch.mockReset();
  });

  it('lets you pick either KAY/O throw before placement and keeps it when aiming or clearing', async () => {
    const shots = [];
    mockCoachFetch.mockImplementation(async (url, init) => {
      if (url.includes('/saved')) return Response.json({ items: [] });
      shots.push(JSON.parse(init.body));
      return Response.json({ verdict: 'Visible', fuse_s: 1.1, bounces: [[0.3, 2, 3, 4], [0.6, 3, 4, 5]] });
    });
    let picking = true;
    const { lab, panel, camera } = createLabHarness({ choosingSpot: () => picking });
    await lab.setRound({ map: 'Bind', round: -1 });
    lab.toggle(true, 'lab');
    await flushMicrotasks();
    const choice = kind => panel.querySelector(`[data-kind="${kind}"]`);
    const preview = () => panel.querySelector('#fl-sim-btn');
    expect(panel).toHaveTextContent('KAY/O');
    expect(panel).toHaveTextContent('FLASH/drive');
    expect(choice('underhand')).toHaveTextContent(/underhand.*short/i);
    expect(choice('overhand')).toHaveTextContent(/overhand.*long/i);
    expect(choice('underhand')).toHaveAttribute('aria-pressed', 'true');
    choice('overhand').focus();
    choice('overhand').click();
    expect(choice('overhand')).toHaveFocus();
    expect(choice('overhand')).toHaveAttribute('aria-pressed', 'true');
    expect(choice('underhand')).toHaveAttribute('aria-pressed', 'false');
    expect(preview()).toBeDisabled();
    await lab.runLabSimulate();
    expect(shots).toHaveLength(0);
    picking = false;
    camera.position.set(1, 1.6, 2);
    lab.clearPreview();
    expect(preview()).toBeEnabled();
    expect(preview()).toHaveTextContent(/preview overhand/i);
    preview().click();
    await flushMicrotasks();
    expect(shots[0]).toMatchObject({ kind: 'overhand', x: 100, y: 200, z: 160 });
    expect(panel.querySelector('.fl-res')).toHaveTextContent(/overhand.*1.1 s.*2 bounces/i);
    choice('underhand').click();
    await flushMicrotasks();
    expect(shots.map(s => s.kind)).toEqual(['overhand', 'underhand']);
    panel.querySelector('#fl-clear-btn').click();
    expect(choice('underhand')).toHaveAttribute('aria-pressed', 'true');
    expect(preview()).toHaveTextContent(/preview underhand/i);
  });

  it('shows where to put the crosshair and how much wiggle room the throw has', async () => {
    mockCoachFetch.mockImplementation(async (url) => {
      if (url.includes('/saved')) return Response.json({ items: [] });
      return Response.json({
        verdict: 'Blinds 9 sightlines.', fuse_s: 1.6, bounces: [],
        lineup: { anchor: { point: [400, 0, 300], distance_m: 23.4 }, aim_wiggle_m: 0.9, step_wiggle_m: 0.4 },
      });
    });
    const onSnapshot = vi.fn((pose, zoom) => `data:image/jpeg;zoom=${zoom}`);
    const { lab, panel, camera } = createLabHarness({ choosingSpot: () => false, onSnapshot });
    await lab.setRound({ map: 'Bind', round: -1 });
    lab.toggle(true, 'lab');
    await flushMicrotasks();
    camera.position.set(1, 1.6, 2);
    panel.querySelector('#fl-sim-btn').click();
    await flushMicrotasks();
    expect(onSnapshot.mock.calls.map(([, zoom]) => zoom)).toEqual([1, 4]);
    expect(onSnapshot.mock.calls[0][0]).toMatchObject({ x: 100, y: 200, z: 160 });
    const card = panel.querySelector('.fl-anchor');
    expect(card).toHaveTextContent(/aim here/i);
    expect(card).toHaveTextContent('23.4 m away');
    expect([...card.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['data:image/jpeg;zoom=1', 'data:image/jpeg;zoom=4']);
    expect(card.querySelector('.fl-feel')).toHaveAttribute('data-grade', 'forgiving');
    panel.querySelector('#fl-clear-btn').click();
    expect(panel.querySelector('.fl-anchor')).toBeNull();
  });

  it('says what share of the usual holds a throw blinds', () => {
    expect(holdsLine({ site: 'B', blinded_share: 0.64, pop_share: 0.3, spots: [{}] }))
      .toBe('B site: blinds 64% of the usual Immortal+ holds, 30% as pop-flashes. Early call: not yet shown to predict real blinds.');
    expect(holdsLine(null)).toBe('');
    expect(holdsLine({ site: 'A', blinded_share: 0, pop_share: 0, spots: [] })).toBe('');
  });

  it('grades wiggle room by the worst of aim and footing error', () => {
    expect(lineupFeel({ aim_wiggle_m: 0.6, step_wiggle_m: 1.2 }).grade).toBe('forgiving');
    expect(lineupFeel({ aim_wiggle_m: 2.4, step_wiggle_m: 0.3 }).grade).toBe('careful');
    expect(lineupFeel({ aim_wiggle_m: 0.5, step_wiggle_m: 7 }).grade).toBe('tight');
    expect(lineupFeel(null)).toBeNull();
  });

  it('loads saved lineups from the overview with the saved throw, eye and aim', async () => {
    const saved = { id: 'fl-1', side: 'defense', name: 'B <Lamps>', kind: 'overhand', eye: [120, 320, 160], yaw: 35, pitch: 8 };
    const shots = [];
    mockCoachFetch.mockImplementation(async (url, init) => {
      if (url.includes('/saved')) return Response.json({ items: [saved] });
      shots.push(JSON.parse(init.body));
      return Response.json({ verdict: 'Loaded throw', fuse_s: 1.3 });
    });
    let picking = true;
    const { lab, panel, onTeleportCamera } = createLabHarness({ choosingSpot: () => picking });
    onTeleportCamera.mockImplementation(() => { picking = false; lab.clearPreview(); });
    await lab.setRound({ map: 'Bind', round: -1 });
    lab.toggle(true, 'lab');
    await flushMicrotasks();
    const savedButton = panel.querySelector('#fl-saved-toggle');
    expect(savedButton).toHaveAccessibleName(/saved lineups.*1/i);
    savedButton.click();
    expect(savedButton).toHaveAttribute('aria-expanded', 'true');
    const load = panel.querySelector('[data-load="fl-1"]');
    expect(load).toBeVisible();
    expect(load).toHaveTextContent(/B <Lamps>.*defense.*overhand/i);
    expect(load.querySelector('lamps')).toBeNull();
    load.click();
    await flushMicrotasks();
    const pose = { x: 120, y: 320, z: 160, yaw: 35, pitch: 8 };
    expect(onTeleportCamera).toHaveBeenCalledWith(pose);
    expect(shots).toEqual([{ map: 'Bind', kind: 'overhand', ...pose }]);
    expect(panel.querySelector('[data-kind="overhand"]')).toHaveAttribute('aria-pressed', 'true');
    expect(panel.querySelector('#fl-saved-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(panel.querySelector('.fl-res')).toHaveTextContent('B <Lamps>');
    panel.querySelector('[data-kind="underhand"]').click();
    await flushMicrotasks();
    expect(panel.querySelector('.fl-res')).not.toHaveTextContent('B <Lamps>');
  });

  it('renders only known grade classes and finite flash timings', async () => {
    const markup = '<i data-untrusted>text</i>';
    mockCoachFetch.mockImplementation(async (url) => {
      if (url.includes('/flashes')) {
        return Response.json({ flashes: [
          { grade: 'A', t: 1, dodge_ms: 125 },
          { grade: 'D" data-untrusted="yes', t: 2, dodge_ms: 'invalid' },
        ] });
      }
      if (url.includes('/simulate')) return Response.json({ fuse_s: markup, bounces: { length: markup } });
      return Response.json({ items: [] });
    });
    const { lab, panel } = createLabHarness();
    await lab.setRound({ map: 'Bind', match_id: 'match-1', round: 0 });
    lab.toggle(true, 'grade');
    expect(panel.querySelector('.fl-g-a')?.textContent).toBe('A');
    expect(panel.querySelector('[data-untrusted]')).toBeNull();
    expect(panel.textContent).toContain('125 ms');
    expect(panel.textContent).not.toContain('invalid ms');
    panel.querySelector('[data-tab="lab"]').click();
    panel.querySelector('#fl-sim-btn').click();
    await flushMicrotasks();
    expect(panel.querySelector('.fl-res')).not.toBeNull();
    expect(panel.querySelector('[data-untrusted]')).toBeNull();
  });

  it('does not hijack camera or wipe Sandbox when user switches tabs mid-search', async () => {
    let resolveImprove;
    mockCoachFetch.mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/api/flash-lab/saved')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (s.includes('/rounds/0/flashes/improve')) {
        return new Promise((resolve) => {
          resolveImprove = () =>
            resolve(
              new Response(
                JSON.stringify({
                  alternative: {
                    kind: 'underhand',
                    yaw: 18,
                    pitch: 6,
                    summary: 'Blinds Raze cleanly.',
                    forgiving: true,
                    pop: [4.2, 2000, 1000, 280],
                    path: [[3.2, 1000, 1000, 276], [4.2, 2000, 1000, 280]],
                    bounces: [],
                  },
                }),
                { status: 200 },
              ),
            );
        });
      }
      if (s.includes('/rounds/0/flashes')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              flashes: [
                {
                  grade: 'D',
                  grade_id: 'r1-u1',
                  is_kayo: true,
                  t: 3.2,
                  kind: 'KAY/O Left-click',
                  path_source: 'recorded',
                  dodge_ms: null,
                  dodge_label: 'No enemies',
                  reason: 'Missed.',
                  origin: [1000, 1000, 276],
                  actual_path: [[3.2, 1000, 1000, 276]],
                  actual_pop: [4.8, 2000, 1000, 280],
                  alternative: null,
                },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const { lab, panel, onSeek, onLookFromEye } = createLabHarness();
    await lab.setRound({ map: 'Bind', match_id: 'match-1', round: 0 });
    lab.toggle(true, 'grade');

    const improveBtn = panel.querySelector('[data-improve="0"]');
    expect(improveBtn).not.toBeNull();
    improveBtn.click();

    // Switch to Sandbox before improve resolves
    panel.querySelector('[data-tab="lab"]').click();
    expect(lab.tab).toBe('lab');

    resolveImprove();
    await flushMicrotasks();

    // Alternative was saved, but Sandbox stayed active and camera/seek were NOT hijacked
    expect(lab.flashes[0].alternative?.summary).toBe('Blinds Raze cleanly.');
    expect(lab.tab).toBe('lab');
    expect(onSeek).not.toHaveBeenCalled();
    expect(onLookFromEye).not.toHaveBeenCalled();
  });

  it('ignores stale improve response if the user switches rounds before it resolves', async () => {
    let resolveImprove;
    mockCoachFetch.mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/api/flash-lab/saved')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (s.includes('/rounds/0/flashes/improve')) {
        return new Promise((resolve) => {
          resolveImprove = () =>
            resolve(
              new Response(
                JSON.stringify({
                  alternative: { kind: 'underhand', yaw: 10, pitch: 5, summary: 'Stale R1 alt', pop: [4, 1, 2, 3], path: [], bounces: [] },
                }),
                { status: 200 },
              ),
            );
        });
      }
      if (s.includes('/rounds/0/flashes')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              flashes: [{ grade: 'D', grade_id: 'r1-u1', is_kayo: true, t: 3.2, kind: 'KAY/O', reason: 'Miss', alternative: null }],
            }),
            { status: 200 },
          ),
        );
      }
      if (s.includes('/rounds/1/flashes')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              flashes: [{ grade: 'C', grade_id: 'r2-u1', is_kayo: true, t: 5.0, kind: 'KAY/O', reason: 'Slow', alternative: null }],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const { lab, panel, onSeek } = createLabHarness();
    await lab.setRound({ map: 'Bind', match_id: 'match-1', round: 0 });
    lab.toggle(true, 'grade');
    panel.querySelector('[data-improve="0"]').click();

    // Move to round 2 before round 1 search returns
    await lab.setRound({ map: 'Bind', match_id: 'match-1', round: 1 });
    resolveImprove();
    await flushMicrotasks();

    expect(lab.flashes[0].grade_id).toBe('r2-u1');
    expect(lab.flashes[0].alternative).toBeNull();
    expect(onSeek).not.toHaveBeenCalled();
  });

  it('surfaces an alert error and still renders saved throws when autoThrowId is missing', async () => {
    mockCoachFetch.mockImplementation((url) => {
      if (String(url).includes('/api/flash-lab/saved')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [{ id: 'fl-real', name: 'A Lamps RMB', kind: 'underhand', eye: [100, 200, 300], yaw: 12, pitch: 8 }],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const { lab, panel } = createLabHarness();
    lab.toggle(true, 'lab');
    await lab.setRound({ map: 'Bind', round: -1 }, { autoThrowId: 'fl-deleted' });
    lab.toggle(true, 'lab');
    await flushMicrotasks();

    expect(panel.querySelector('[role="alert"]')?.textContent).toContain('not found');
    expect(panel.textContent).toContain('A Lamps RMB');
  });

  it('plays a sandbox throw once and then releases the render loop', async () => {
    mockCoachFetch.mockImplementation(async url => new Response(JSON.stringify(
      String(url).includes('/saved') ? { items: [] } : {
        label: 'Throw', verdict: 'Preview', fuse_s: 1, bounces: [], pop: [1, 300, 0, 180],
        path: [[0, 0, 0, 160], [0.5, 150, 0, 200], [1, 300, 0, 180]],
      },
    )));
    const { lab } = createLabHarness();
    await lab.setRound({ map: 'Bind', round: -1 });
    lab.toggle(true, 'lab');
    await lab.runLabSimulate();
    expect(lab.tick(0.05)).toBe(true);
    expect(lab.tick(1.7)).toBe(true);
    expect(lab.tick(0.05)).toBe(false);
    lab.dispose();
  });

  it('hides Round grades and My spot in map-only mode (no match_id) and forces Sandbox', async () => {
    mockCoachFetch.mockImplementation((url) => {
      if (String(url).includes('/api/flash-lab/saved')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const { lab, panel } = createLabHarness();
    await lab.setRound({ map: 'Bind', round: -1 });
    lab.toggle(true, 'grade');
    await flushMicrotasks();

    expect(lab.tab).toBe('lab');
    expect(panel.querySelector('[data-tab="grade"]')).toBeNull();
    expect(panel.querySelector('#fl-snap-btn')).toBeNull();
  });

  it('shows the selected throw while waiting and clears stale feedback on cancel or failure', async () => {
    const pending = [];
    mockCoachFetch.mockImplementation((url) => url.endsWith('/simulate')
      ? new Promise((resolve) => pending.push(resolve))
      : Promise.resolve(Response.json({ items: [] })));
    const { lab, panel } = createLabHarness();
    await lab.setRound({ map: 'Bind', round: -1 });
    lab.toggle(true, 'lab');
    const preview = () => panel.querySelector('#fl-sim-btn');
    const status = () => panel.querySelector('[role="status"]')?.textContent;
    preview().focus();
    preview().click();
    expect(status()).toMatch(/underhand.*Bind/i);
    expect(preview()).toHaveAttribute('aria-busy', 'true');
    expect(preview()).toHaveFocus();
    pending.shift()(Response.json({ verdict: 'Initial result', path: [], pop: [1, 0, 0, 100] }));
    await flushMicrotasks();
    expect(panel.textContent).toContain('Initial result');
    expect(preview()).toHaveFocus();
    panel.querySelector('[data-kind="overhand"]').click();
    expect(status()).toMatch(/overhand.*Bind/i);
    expect(panel.textContent).not.toContain('Initial result');
    expect(panel.querySelector('#fl-save-form')).toBeNull();
    panel.querySelector('#fl-clear-btn').click();
    expect(status()).toBeUndefined();
    pending.shift()(Response.json({ verdict: 'Cancelled result' }));
    await flushMicrotasks();
    expect(panel.textContent).not.toContain('Cancelled result');
    preview().click();
    pending.shift()(Response.json({ detail: 'Simulator busy' }, { status: 429 }));
    await flushMicrotasks();
    expect(panel.querySelector('[role="alert"]')).toHaveTextContent('Simulator busy');
    expect(status()).toBeUndefined();
    expect(preview()).toBeEnabled();
    expect(preview()).not.toHaveAttribute('aria-busy', 'true');
  });

  it('discards out-of-order and post-close runLabSimulate responses without rendering stale verdicts', async () => {
    const resolvers = [];
    mockCoachFetch.mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/api/flash-lab/saved')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (s.includes('/api/flash-lab/simulate')) {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const { lab, panel } = createLabHarness();
    await lab.setRound({ map: 'Bind', match_id: 'match-1', round: 0 });
    lab.toggle(true, 'lab');

    // Fire sim #1 and sim #2 back-to-back
    panel.querySelector('#fl-sim-btn').click();
    panel.querySelector('#fl-sim-btn').click();
    expect(resolvers).toHaveLength(2);

    // Sim #2 resolves first with "Second result"
    resolvers[1](
      new Response(JSON.stringify({ verdict: 'Second result', fuse_s: 1.6, bounces: [], path: [], pop: [1.6, 0, 0, 100] }), { status: 200 }),
    );
    await flushMicrotasks();
    expect(panel.textContent).toContain('Second result');

    // Stale sim #1 resolves later -> must be discarded
    resolvers[0](
      new Response(JSON.stringify({ verdict: 'Stale first result', fuse_s: 1.6, bounces: [], path: [], pop: [1.6, 0, 0, 100] }), { status: 200 }),
    );
    await flushMicrotasks();
    expect(panel.textContent).toContain('Second result');
    expect(panel.textContent).not.toContain('Stale first result');

    // Fire sim #3 then close panel before it resolves -> must be discarded
    panel.querySelector('#fl-sim-btn').click();
    expect(resolvers).toHaveLength(3);
    lab.toggle(false);
    resolvers[2](
      new Response(JSON.stringify({ verdict: 'Ghost after close', fuse_s: 1.6, bounces: [], path: [], pop: [1.6, 0, 0, 100] }), { status: 200 }),
    );
    await flushMicrotasks();
    expect(panel.textContent).not.toContain('Ghost after close');
  });
});

it('keeps recorded and hypothetical tubes distinct and all guides out of the depth buffer', () => {
  const { scene, lab } = createLabHarness();
  const guides = scene.children[0].children;
  const paths = guides.filter(o => o.renderOrder === ORDER.path);
  expect(paths.map(o => o.material.color.getHex())).toEqual([0xff9d47, 0x4ef2a1]);
  for (const item of guides) {
    expect(item.material.depthWrite).toBe(false);
    expect(item.material.depthTest).toBe(item.renderOrder < ORDER.aim);
  }
  lab.dispose();
});
