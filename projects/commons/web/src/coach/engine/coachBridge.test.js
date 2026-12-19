import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  clearCoachBridgeCache,
  coachFetch,
  configureCoachBridge,
  normalizeLocalNodeUrl,
  prefetchCoach3DSession,
  registerBridgeCacheClearer,
  resolveBridgeAssetUrl,
} from './coachBridge.js';
import { sourceCamera } from './source-camera.js';
import { analyze, fights } from './study-analysis.js';

function sampleReplayDoc() {
  return {
    map: 'Bind',
    rounds: [{ start: 0, buy_end: 10000 }],
    players: {
      'p-me': { name: 'bubbal#ooloo', agent: 'KAY/O', team: 'Blue', tracked: true },
      'p-foe': { name: 'Rival#NA1', agent: 'Raze', team: 'Red', tracked: true },
      'p-mate': { name: 'Ally#NA1', agent: 'Omen', team: 'Blue', tracked: true },
    },
    tracks: {
      'p-me': [
        [14000, 1000, 1000, 200, 0, 0, 0],
        [14500, 1000, 1000, 200, 0, 0, 0],
        [15000, 1000, 1000, 200, 0, 0, 0],
      ],
      'p-foe': [
        [14000, 2500, 1000, 200, 180, 0, 520],
        [14500, 2400, 1000, 200, 180, 0, 520],
        [15000, 2300, 1000, 200, 180, 0, 100],
      ],
      'p-mate': [
        [14000, 800, 1200, 200, 0, 0, 0],
        [15000, 900, 1100, 200, 0, 0, 0],
      ],
    },
    shots: [
      { t: 14950, puuid: 'p-me', x: 1000, y: 1000, z: 276, yaw: 0, pitch: 0, view_yaw: 0, view_pitch: 0, weapon: 'Guardian' },
    ],
    damage: [
      { t: 14950, shot: 0, puuid: 'p-me', victim: 'p-foe', x: 2300, y: 1000, z: 276, part: 'head', damage: 195, killed: true },
    ],
    flashes: [
      {
        t: 13200,
        round: 0,
        puuid: 'p-me',
        kind: 'kayo_flash',
        x: 1000,
        y: 1000,
        z: 276,
        yaw: 340,
        path: [
          [13200, 1000, 1000, 276],
          [14400, 2100, 1000, 290],
        ],
        pop: [14400, 2100, 1000, 290],
        hits: [{ puuid: 'p-foe', seconds: 2.0, t: 14400 }],
      },
    ],
    utility: [],
    abilities: [],
  };
}

function sampleMatchRec() {
  return {
    match_id: 'match-1',
    map_id: 'bind',
    study_summary_json: { focus_puuid: 'p-me' },
    fights: [
      {
        fight_id: 'r1-f1',
        round_num: 0,
        t_ms: 14950,
        category: 'kill',
        metrics_json: {
          t_in_round_ms: 4950,
          is_kill: true,
          opponent_puuid: 'p-foe',
          opponent_agent: 'Raze',
          weapon: 'Guardian',
          distance_m: 13.0,
          intel_clues: [],
        },
        reel_tags: ['kill', 'headshot'],
      },
    ],
    utility_grades: [
      {
        grade_id: 'r1-u1',
        round_num: 0,
        ability: 'kayo_flash',
        grade: 'A',
        better_throw_json: {
          t_ms: 13200,
          origin_cm: [1000, 1000, 276],
          path: [
            [13200, 1000, 1000, 276],
            [14400, 2100, 1000, 290],
          ],
          pop: [14400, 2100, 1000, 290],
          enemies_blinded: 1,
          allies_blinded: 0,
          verdict: 'Full-blinded Raze (2.0 s).',
        },
      },
    ],
  };
}

describe('coachBridge contracts', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCoachBridgeCache();
    configureCoachBridge({
      getToken: () => 'tok-test',
      gameId: 'valorant',
      maps: [
        {
          game_id: 'valorant',
          map_id: 'bind',
          display_name: 'Bind',
          asset_root: '/coach/assets/v/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/valorant/bind',
        },
      ],
    });
  });

  it('produces round intel accepted by Fight Study analysis and moments with positions', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(sampleReplayDoc()), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const roundRes = await coachFetch('/api/replays/match-1/rounds/0?world=1');
    expect(roundRes.ok).toBe(true);
    const round = await roundRes.json();

    const acceptedFights = fights(round);
    expect(acceptedFights).toHaveLength(1);
    expect(acceptedFights[0].me).toBe('p-me');
    expect(acceptedFights[0].enemy).toBe('p-foe');
    expect(acceptedFights[0].clues.some((c) => c.kind === 'footsteps')).toBe(true);

    const study = analyze(round, acceptedFights[0]);
    expect(study.contact).not.toBeNull();
    expect(study.shots.length).toBeGreaterThan(0);

    const momentsRes = await coachFetch('/api/replays/match-1/moments');
    const momentsData = await momentsRes.json();
    expect(momentsData.moments).toHaveLength(1);
    expect(Object.keys(momentsData.moments[0].positions)).toContain('p-me');
    expect(momentsData.moments[0].sentence).toContain('Raze');
  });

  it('maps Flash Lab x/y/z coordinates, saved throw items, and POST delete without junk writes', async () => {
    let savedOnServer = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const s = String(url);
      if (s.includes('/coach/flash/simulate')) {
        const body = JSON.parse(init.body);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              kind: body.kind,
              label: 'KAY/O Left-click',
              fuse_s: 1.6,
              pop: [1.6, body.origin_cm[0] + 100, body.origin_cm[1], body.origin_cm[2]],
              path: [[0, ...body.origin_cm]],
              bounces: [],
              verdict: 'Pop-flash',
              verdicts: [],
            }),
            { status: 200 },
          ),
        );
      }
      if (s.includes('/coach/playbooks') && (!init.method || init.method === 'GET')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              playbooks: [{ map_id: 'bind', side: 'attack', plan_json: {}, saved_throws_json: savedOnServer }],
            }),
            { status: 200 },
          ),
        );
      }
      if (s.includes('/coach/playbooks/bind/attack') && init.method === 'PUT') {
        const body = JSON.parse(init.body);
        savedOnServer = body.saved_throws_json;
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    // Simulate sends x, y, z and wraps yaw > 360
    const simRes = await coachFetch('/api/flash-lab/simulate', {
      method: 'POST',
      body: JSON.stringify({ map: 'Bind', x: 1234, y: -567, z: 200, yaw: 415, pitch: 12, kind: 'overhand' }),
    });
    const simData = await simRes.json();
    expect(simData.label).toBe('KAY/O Left-click');
    const simCall = fetchSpy.mock.calls.find(([u]) => String(u).includes('/coach/flash/simulate'));
    const sent = JSON.parse(simCall[1].body);
    expect(sent.origin_cm).toEqual([1234, -567, 200]);
    expect(sent.yaw_deg).toBe(55);

    // Save throw -> returns { items } with name & eye
    const saveRes = await coachFetch('/api/flash-lab/saved', {
      method: 'POST',
      body: JSON.stringify({ map: 'Bind', name: 'A Lamps bank', kind: 'underhand', x: 100, y: 200, z: 300, yaw: 15, pitch: 5 }),
    });
    const saveData = await saveRes.json();
    expect(saveData.items).toHaveLength(1);
    expect(saveData.items[0].name).toBe('A Lamps bank');
    expect(saveData.items[0].eye).toEqual([100, 200, 300]);

    // Delete via POST { action: 'delete' } removes it cleanly instead of appending junk
    const delRes = await coachFetch('/api/flash-lab/saved', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete', id: saveData.items[0].id, map: 'Bind' }),
    });
    const delData = await delRes.json();
    expect(delData.items).toHaveLength(0);
    expect(savedOnServer).toHaveLength(0);
  });

  it('returns actual_path on round flashes and explicit 501 on unavailable cloud stubs', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(sampleReplayDoc()), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const flRes = await coachFetch('/api/replays/match-1/rounds/0/flashes');
    const flData = await flRes.json();
    expect(flData.flashes).toHaveLength(1);
    expect(flData.flashes[0].actual_path).toHaveLength(2);
    expect(flData.flashes[0].path_source).toBe('recorded');

    const covRes = await coachFetch('/api/caught');
    expect(covRes.status).toBe(501);

    const extRes = await coachFetch('https://evil.example/ssrf');
    expect(extRes.status).toBe(404);
  });

  it('evaluates adjusted throws by round flash index and returns player ID strings for exposed and missing', async () => {
    const doc = sampleReplayDoc();
    // Put an enemy flash at index 0, my first flash at index 1 (t=13200), my second flash at index 2 (t=14200)
    doc.flashes = [
      { t: 12000, round: 0, puuid: 'p-foe', kind: 'phoenix_curveball', x: 2400, y: 1000, z: 276, yaw: 180, path: [], pop: null, hits: [] },
      doc.flashes[0],
      { t: 14200, round: 0, puuid: 'p-me', kind: 'kayo_flash', x: 1050, y: 1000, z: 276, yaw: 10, path: [], pop: null, hits: [] },
    ];
    // Add an untracked living teammate to verify `missing` only includes missing-track IDs
    doc.players['p-no-track'] = { name: 'Ghost#NA1', agent: 'Sova', team: 'Blue', tracked: false };

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      if (s.includes('/coach/flash/simulate')) {
        const body = JSON.parse(init.body);
        expect(body.yaw_deg).toBeGreaterThanOrEqual(-180);
        expect(body.yaw_deg).toBeLessThanOrEqual(180);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              kind: body.kind,
              pop: [1.6, 2000, 1000, 290],
              path: [[0, ...body.origin_cm], [1.6, 2000, 1000, 290]],
              bounces: [],
              verdicts: [{ id: 'p-foe', label: 'Raze', blinded: true, dodge_ms: 140, pop_flash: true }],
              mate_verdicts: [{ id: 'p-mate', label: 'Omen', blinded: true, dodge_ms: 210, pop_flash: true }],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const res = await coachFetch('/api/replays/match-1/rounds/0/flashes', {
      method: 'POST',
      body: JSON.stringify({ index: 1, yaw: 75, pitch: 8, kind: 'overhand' }),
    });
    expect(res.ok).toBe(true);
    const data = await res.json();
    // Selected index 1 (t=13200 -> 3.2 s relative to buy_end=10000), NOT index 2 (4.2 s)
    expect(data.t).toBe(3.2);
    // exposed holds player ID strings for BOTH blinded enemies and blinded teammates
    expect(data.exposed).toEqual(['p-foe', 'p-mate']);
    // missing holds ONLY players lacking track samples
    expect(data.missing).toEqual(['p-no-track']);
  });

  it('triggers /coach/flash/improve on demand and returns a formatted green-arc alternative', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(sampleReplayDoc()), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      if (s.includes('/coach/flash/improve') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        expect(body.grade_id).toBe('r1-u1');
        return Promise.resolve(
          new Response(
            JSON.stringify({
              cached: false,
              alternative: {
                kind: 'underhand',
                yaw_deg: 24,
                pitch_deg: 10,
                verdict: 'Blinds Raze with 0 team-flashes.',
                forgiving: true,
                dodge_ms: 110,
                pop: [1.0, 2100, 1050, 285],
                path: [[0, 1000, 1000, 276], [1.0, 2100, 1050, 285]],
                bounces: [[0.4, 1500, 1020, 290]],
              },
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const res = await coachFetch('/api/replays/match-1/rounds/0/flashes/improve', {
      method: 'POST',
      body: JSON.stringify({ grade_id: 'r1-u1', throw_t: 3.2 }),
    });
    expect(res.ok).toBe(true);
    const data = await res.json();
    expect(data.alternative.kind).toBe('underhand');
    expect(data.alternative.forgiving).toBe(true);
    expect(data.alternative.pop[0]).toBeCloseTo(4.2, 2);
    expect(data.alternative.bounces).toHaveLength(1);
  });

  it('propagates timed_out and backend note when /coach/flash/improve hits the search budget', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(sampleReplayDoc()), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      if (s.includes('/coach/flash/improve') && init.method === 'POST') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              alternative: null,
              timed_out: true,
              note: 'Search hit the 400 ms time budget; try Flash Lab Sandbox.',
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const res = await coachFetch('/api/replays/match-1/rounds/0/flashes/improve', {
      method: 'POST',
      body: JSON.stringify({ grade_id: 'r1-u1', throw_t: 3.2 }),
    });
    expect(res.ok).toBe(true);
    const data = await res.json();
    expect(data.alternative).toBeNull();
    expect(data.timed_out).toBe(true);
    expect(data.note).toContain('400 ms time budget');
  });

  it('serves read-only shared replays and versioned map assets without Authorization headers, shares prefetch cache key, and clears roundCache on mode switch', async () => {
    const ver = 'b'.repeat(64);
    const token = 'val:match-1.secretTokenForJason1234567890';
    const clearer = vi.fn();
    registerBridgeCacheClearer(clearer);

    const store = new Map();
    const fakeCache = {
      match: async (k) => store.get(k)?.clone() || undefined,
      put: async (k, v) => { store.set(k, v.clone()); },
      keys: async () => [...store.keys()],
      delete: async (k) => store.delete(k),
    };
    const prevCaches = globalThis.caches;
    globalThis.caches = { open: async () => fakeCache, delete: async () => true };

    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
        const s = String(url);
        if (s.includes('/coach/assets/v/')) {
          return Promise.resolve(new Response('{"meshes":[]}', { status: 200 }));
        }
        if (s.includes(`/coach/shared/${encodeURIComponent(token)}/replay`)) {
          return Promise.resolve(new Response(JSON.stringify(sampleReplayDoc()), { status: 200 }));
        }
        if (s.includes(`/coach/shared/${token}/assets/v/${ver}/Bind.scene.json.gz`)) {
          return Promise.resolve(new Response('{"meshes":[]}', { status: 200 }));
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      });

      // Prefetch as signed-in user populates the versioned asset cache
      const authedMap = {
        game_id: 'valorant',
        map_id: 'bind',
        display_name: 'Bind',
        version_sha256: ver,
        asset_root: `/coach/assets/v/${ver}/valorant/bind`,
      };
      prefetchCoach3DSession({ token: 'tok-owner', gameId: 'valorant', maps: [authedMap], mapMeta: authedMap });
      await new Promise((r) => setTimeout(r, 10));
      const beforeViewerFetches = fetchSpy.mock.calls.filter(([u]) => String(u).includes('Bind.scene.json.gz')).length;
      expect(beforeViewerFetches).toBe(1);
      const metadata = await coachFetch('/api/maps3d/Bind');
      expect(metadata.ok).toBe(true);
      expect(fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/Bind.json?viewer=1'))).toHaveLength(1);
      expect([...store.keys()].some(k => String(k).endsWith('/Bind.json?viewer=1'))).toBe(true);

      // Opening the viewer hits the exact same cache entry (no duplicate fetch!)
      const hitRes = await coachFetch('/api/maps3d/Bind/scene.json.gz');
      expect(hitRes.ok).toBe(true);
      const afterViewerFetches = fetchSpy.mock.calls.filter(([u]) => String(u).includes('Bind.scene.json.gz')).length;
      expect(afterViewerFetches).toBe(1);

      // Switching to shareToken clears registered round caches and works without Authorization
      clearer.mockClear();
      store.clear();
      configureCoachBridge({
        getToken: () => '',
        shareToken: token,
        sharedMatch: sampleMatchRec(),
        gameId: 'valorant',
        maps: [
          {
            game_id: 'valorant',
            map_id: 'bind',
            display_name: 'Bind',
            version_sha256: ver,
            asset_root: `/coach/shared/${token}/assets/v/${ver}`,
          },
        ],
      });
      expect(clearer).toHaveBeenCalledWith(null);

      const assetRes = await coachFetch('/api/maps3d/Bind/scene.json.gz');
      expect(assetRes.ok).toBe(true);
      const assetCall = fetchSpy.mock.calls.find(([u]) => String(u).includes(`/assets/v/${ver}/Bind.scene.json.gz`));
      expect(assetCall[1]?.headers?.Authorization).toBeUndefined();

      const roundRes = await coachFetch('/api/replays/match-1/rounds/0?world=1');
      expect(roundRes.ok).toBe(true);
      const roundData = await roundRes.json();
      expect(roundData.map).toBe('Bind');

      // Read-only protections in share mode
      const saveRes = await coachFetch('/api/flash-lab/saved', {
        method: 'POST',
        body: JSON.stringify({ map: 'Bind', name: 'Test', x: 0, y: 0, z: 100 }),
      });
      expect(saveRes.status).toBe(403);

      const impRes = await coachFetch('/api/replays/match-1/rounds/0/flashes/improve', {
        method: 'POST',
        body: JSON.stringify({ grade_id: 'r1-u1', throw_t: 3.2 }),
      });
      const impData = await impRes.json();
      expect(impData.alternative).toBeNull();
      expect(impData.note).toMatch(/Read-only shared replay/i);

      // Switching back from share mode to own copy clears round caches again
      clearer.mockClear();
      configureCoachBridge({ getToken: () => 'tok-owner', shareToken: null, gameId: 'valorant', maps: [authedMap] });
      expect(clearer).toHaveBeenCalledWith(null);
    } finally {
      globalThis.caches = prevCaches;
    }
  });

  it('handles final-round survivors, post-plant saves, revives, and ability deaths before next-round spawn cleanly', async () => {
    const doc = sampleReplayDoc();
    doc.rounds = [
      { start: 0, buy_end: 10000 },
      { start: 30000, buy_end: 35000 },
      { start: 60000, buy_end: 65000 },
    ];
    // Spike telemetry exists: round 0 had a plant (defenders saving -> winner must stay null),
    // round 1 had no plant (Blue revived survivor + Red dead -> Blue wins),
    // round 2 is the final round ending at t=92000 (survivors must NOT get fake deaths!).
    doc.spike = [{ kind: 'plant', t: 18000, x: 1500, y: 1200, site: 'A' }];
    doc.damage = [
      // Round 1: p-me killed at 40000, then revived and moves through 59000; p-foe killed at 50000
      { t: 40000, puuid: 'p-foe', victim: 'p-me', part: 'body', damage: 150, killed: true, x: 1000, y: 1000, z: 200 },
      { t: 50000, puuid: 'p-mate', victim: 'p-foe', part: 'head', damage: 160, killed: true, x: 2200, y: 1000, z: 200 },
    ];
    doc.tracks['p-me'] = [
      // Round 0: dies to non-bullet ability at 16000, THEN has next-round respawn row at 30200 (inside hi+500!)
      [10000, 1000, 1000, 200, 0, 0, 0],
      [16000, 1050, 1000, 200, 0, 0, 0],
      [30200, 1000, 1000, 200, 0, 0, 0],
      // Round 1: dies at 40000, revived and survives to 59000
      [35000, 1000, 1000, 200, 0, 0, 0],
      [40000, 1050, 1000, 200, 0, 0, 0],
      [59000, 1200, 1000, 200, 0, 0, 0],
      // Round 2 (final round): survives until recording stops at 92000
      [65000, 1000, 1000, 200, 0, 0, 0],
      [92000, 1300, 1000, 200, 0, 0, 0],
    ];
    doc.tracks['p-mate'] = [
      [10000, 900, 1000, 200, 0, 0, 0],
      [18000, 1480, 1200, 200, 0, 0, 0],
      [29000, 950, 1000, 200, 0, 0, 0],
      [35000, 900, 1000, 200, 0, 0, 0],
      [59000, 950, 1000, 200, 0, 0, 0],
      [65000, 900, 1000, 200, 0, 0, 0],
      [92000, 980, 1000, 200, 0, 0, 0],
    ];
    doc.tracks['p-foe'] = [
      // Round 0: survives (e.g. saving after bomb plant)
      [10000, 2200, 1000, 200, 180, 0, 0],
      [29000, 2200, 1000, 200, 180, 0, 0],
      // Round 1: killed at 50000
      [35000, 2200, 1000, 200, 180, 0, 0],
      [50000, 2200, 1000, 200, 180, 0, 0],
      // Round 2 (final round): survives until recording stops at 92000
      [65000, 2200, 1000, 200, 180, 0, 0],
      [92000, 2100, 1000, 200, 180, 0, 0],
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    // Round 0: planted -> winner stays null; p-me's non-bullet death at 16000 detected despite respawn row at 30200, NOT misclassified as fall
    const r0 = await (await coachFetch('/api/replays/match-1/rounds/0?world=1')).json();
    expect(r0.winner).toBeNull();
    expect(r0.spike).toHaveLength(1);
    expect(r0.spike[0].z).toBe(110); // derived from planter track z (200) - 90 cm body half-height
    const nonBullet = r0.kills.find((k) => k.victim === 'p-me');
    expect(nonBullet?.cause).toBe('non_bullet');
    expect(r0.intel.fights.find((f) => f.me === 'p-me')?.kind).toBe('death');

    // Round 1: no plant, Blue revived survivor + mate survive while Red died -> Blue wins
    const r1 = await (await coachFetch('/api/replays/match-1/rounds/1?world=1')).json();
    expect(r1.winner).toBe('Blue');
    expect(r1.states?.['p-foe']?.length).toBeGreaterThanOrEqual(2);
    expect(r1.states['p-foe'][0][2]).toBe(100);
    expect(r1.states['p-foe'].at(-1)[2]).toBe(0);
    // Revived player (p-me killed at 40s, moves again at 59s) gets an alive state row with hp = -1 (unknown HP)
    expect(r1.states['p-me'].some((row) => row[2] === 0)).toBe(true);
    expect(r1.states['p-me'].at(-1)[2]).toBe(-1);
    // Because Round 0 winner is unknown (null), cumulative score stays null instead of reporting a fake 1–0
    expect(r1.roundInfo?.scoreBefore).toBeNull();
    expect(r1.roundInfo?.scoreAfter).toBeNull();

    // Round 2 (final round): recording stops at 92000 -> ZERO fake deaths on survivors!
    const r2 = await (await coachFetch('/api/replays/match-1/rounds/2?world=1')).json();
    expect(r2.kills).toHaveLength(0);
    expect(r2.end).toBe(27);
  });

  it('populates roundInfo.scoreBefore and scoreAfter only when every preceding round winner is known', async () => {
    const doc = sampleReplayDoc();
    doc.rounds = [
      { start: 0, buy_end: 5000 },
      { start: 25000, buy_end: 30000 },
      { start: 50000, buy_end: 55000 },
    ];
    // Include spike telemetry in round 2 so rounds 0 & 1 can safely infer elimination winners
    doc.spike = [{ kind: 'plant', t: 60000, x: 1500, y: 1200, site: 'A' }];
    doc.damage = [
      // Round 0: Blue eliminates Red at 12000 -> Blue wins 1-0
      { t: 12000, puuid: 'p-me', victim: 'p-foe', part: 'head', damage: 160, killed: true, x: 2200, y: 1000, z: 200 },
      // Round 1: Red eliminates both Blue players -> Red wins 1-1
      { t: 36000, puuid: 'p-foe', victim: 'p-me', part: 'head', damage: 160, killed: true, x: 1000, y: 1000, z: 200 },
      { t: 38000, puuid: 'p-foe', victim: 'p-mate', part: 'head', damage: 160, killed: true, x: 900, y: 1000, z: 200 },
    ];
    doc.tracks['p-me'] = [
      [5000, 1000, 1000, 200, 0, 0, 0],
      [24000, 1100, 1000, 200, 0, 0, 0],
      [30000, 1000, 1000, 200, 0, 0, 0],
      [36000, 1050, 1000, 200, 0, 0, 0],
      [55000, 1000, 1000, 200, 0, 0, 0],
      [62000, 1100, 1000, 200, 0, 0, 0],
    ];
    doc.tracks['p-mate'] = [
      [5000, 900, 1000, 200, 0, 0, 0],
      [24000, 950, 1000, 200, 0, 0, 0],
      [30000, 900, 1000, 200, 0, 0, 0],
      [38000, 950, 1000, 200, 0, 0, 0],
      [55000, 900, 1000, 200, 0, 0, 0],
      [62000, 950, 1000, 200, 0, 0, 0],
    ];
    doc.tracks['p-foe'] = [
      [5000, 2200, 1000, 200, 180, 0, 0],
      [12000, 2200, 1000, 200, 180, 0, 0],
      [30000, 2200, 1000, 200, 180, 0, 0],
      [49000, 2100, 1000, 200, 180, 0, 0],
      [55000, 2200, 1000, 200, 180, 0, 0],
      [62000, 2100, 1000, 200, 180, 0, 0],
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const r0 = await (await coachFetch('/api/replays/match-1/rounds/0?world=1')).json();
    expect(r0.winner).toBe('Blue');
    expect(r0.roundInfo?.scoreBefore).toEqual([0, 0]);
    expect(r0.roundInfo?.scoreAfter).toEqual([1, 0]);

    const r1 = await (await coachFetch('/api/replays/match-1/rounds/1?world=1')).json();
    expect(r1.winner).toBe('Red');
    expect(r1.roundInfo?.scoreBefore).toEqual([1, 0]);
    expect(r1.roundInfo?.scoreAfter).toEqual([1, 1]);
  });

  it('skips synthetic non-bullet death on a 50 Hz fall so replay-core fall detection owns it', async () => {
    const doc = sampleReplayDoc();
    doc.rounds = [{ start: 0, buy_end: 10000 }, { start: 30000, buy_end: 35000 }];
    doc.damage = [];
    // 50 Hz (20 ms) track of p-foe dropping 3 m at 10 m/s between t=14000 and t=14300
    const fallTrack = [[10000, 2200, 1000, 200, 180, 0, 0]];
    for (let step = 0; step <= 15; step += 1) {
      fallTrack.push([14000 + step * 20, 2200, 1000, 200 - step * 20, 180, 0, 0]);
    }
    doc.tracks['p-me'] = [[10000, 1000, 1000, 200, 0, 0, 0], [29000, 1100, 1000, 200, 0, 0, 0]];
    doc.tracks['p-mate'] = [[10000, 900, 1000, 200, 0, 0, 0], [29000, 950, 1000, 200, 0, 0, 0]];
    doc.tracks['p-foe'] = fallTrack;

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const r0 = await (await coachFetch('/api/replays/match-1/rounds/0?world=1')).json();
    expect(r0.kills.some((k) => k.victim === 'p-foe')).toBe(false);
  });

  it('normalizes Local/Tailnet node URLs and forwards Source routes safely', async () => {
    expect(normalizeLocalNodeUrl('127.0.0.1:8765/')).toBe('http://127.0.0.1:8765');
    expect(normalizeLocalNodeUrl('https://box.tail123.ts.net:8765/foo')).toBe('https://box.tail123.ts.net:8765');
    expect(normalizeLocalNodeUrl('javascript:alert(1)')).toBe('');
    expect(normalizeLocalNodeUrl('http://user:pass@127.0.0.1:8765')).toBe('');

    configureCoachBridge({ localNodeUrl: '' });
    const disconnected = await coachFetch('/api/viewer-rounds');
    expect(disconnected.status).toBe(503);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      if (String(url) === 'http://127.0.0.1:8765/api/viewer-rounds') {
        return Promise.resolve(new Response(JSON.stringify({ rounds: [{ id: 'r1', map: 'de_highrise' }] }), { status: 200 }));
      }
      if (String(url) === 'http://127.0.0.1:8765/api/csgo-maps/de_highrise') {
        return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    configureCoachBridge({ localNodeUrl: 'http://127.0.0.1:8765' });
    expect(resolveBridgeAssetUrl('/api/csgo-radar/de_highrise/upper')).toBe(
      'http://127.0.0.1:8765/api/csgo-radar/de_highrise/upper',
    );
    expect(resolveBridgeAssetUrl('/api/csgo-radar/../../etc/passwd')).toBe('/api/csgo-radar/../../etc/passwd');

    const roundsRes = await coachFetch('/api/viewer-rounds');
    expect(roundsRes.ok).toBe(true);
    expect((await roundsRes.json()).rounds[0].id).toBe('r1');

    const mapRes = await coachFetch('/api/csgo-maps/de_highrise');
    expect(mapRes.ok).toBe(true);

    const badTraversal = await coachFetch('/api/csgo-models/../../secret.json');
    expect(badTraversal.status).toBe(404);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('computes What-if observer POV, hold coverage map, tucked cover hold, and Find less warning choices in cloud mode', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        const doc = sampleReplayDoc();
        doc.flashes[0].kind = 'kayo_flash_drive_underhand';
        doc.tracks['p-me'].unshift([13200, 1000, 1000, 200, 21, 9, 0]);
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        const rec = sampleMatchRec();
        rec.utility_grades.unshift({ grade_id: 'different', round_num: 0, better_throw_json: { t_ms: 10800 } });
        return Promise.resolve(new Response(JSON.stringify(rec), { status: 200 }));
      }
      if (s.includes('/coach/flash/simulate') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        expect(body.recorded_aim).toEqual({ kind: 'underhand', yaw_deg: 21, pitch_deg: 9 });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              kind: body.kind,
              pop: [1.2, 2100, 1000, 290],
              path: [[0, ...body.origin_cm], [1.2, 2100, 1000, 290]],
              bounces: [[0.5, 1600, 1000, 295]],
              verdicts: (body.enemies || []).map((en) => ({
                id: en.id,
                label: en.label,
                blinded: true,
                dodge_ms: 180,
                pop_flash: true,
                angle_deg: 14.2,
                reason: null,
              })),
              mate_verdicts: [],
              recorded_verdicts: (body.enemies || []).map((en) => ({
                id: en.id,
                label: en.label,
                blinded: true,
                dodge_ms: 420,
                pop_flash: false,
                angle_deg: 18.0,
                reason: null,
              })),
            }),
            { status: 200 },
          ),
        );
      }
      if (s.includes('/coach/flash/hold') && init.method === 'POST') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              pose_cm: [2360, 1120, 200],
              yaw_deg: 185.0,
              distance_m: 1.4,
              tucked: true,
              views: [[4.0, false], [4.1, false]],
              direct: true,
              warning: 160,
            }),
            { status: 200 },
          ),
        );
      }
      if (s.includes('/coach/flash/improve') && init.method === 'POST') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              alternative: {
                kind: 'underhand',
                yaw_deg: 12,
                pitch_deg: 6,
                dodge_ms: 140,
                enemies_blinded: ['Raze'],
                verdict: 'Pop-flash on Raze',
                pop: [1.0, 2100, 1000, 290],
                path: [[0, 1000, 1000, 276], [1.0, 2100, 1000, 290]],
                bounces: [],
              },
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    // 1. What-if observer POV with turn reaction
    const wiRes = await coachFetch('/api/replays/match-1/rounds/0/flashes', {
      method: 'POST',
      body: JSON.stringify({ index: 0, observer: 'p-foe', reaction: 'recorded', kind: 'underhand', yaw: 12, pitch: 6 }),
    });
    expect(wiRes.ok).toBe(true);
    const wi = await wiRes.json();
    expect(wi.pov.warning).toBe(180);
    expect(wi.pov.recordedWarning).toBe(420);
    expect(wi.pov.blind).toBe(true);
    expect(wi.pov.camera.length).toBeGreaterThan(0);
    expect(wi.pov.sounds.length).toBeGreaterThanOrEqual(2);

    // 2. Hold Coverage Map
    const covRes = await coachFetch('/api/replays/match-1/rounds/0/coverage', {
      method: 'POST',
      body: JSON.stringify({ index: 0, kind: 'underhand', yaw: 12, pitch: 6 }),
    });
    expect(covRes.ok).toBe(true);
    const cov = await covRes.json();
    expect(cov.holds.length).toBeGreaterThanOrEqual(1);
    expect(cov.holds[0].recorded.warning).toBe(420);
    expect(cov.holds[0].trial.warning).toBe(180);
    expect(cov.flight?.pop).toHaveLength(4);

    // 3. What if they tucked? (/hold)
    const holdRes = await coachFetch('/api/replays/match-1/rounds/0/hold?observer=p-foe&player=p-me&at=4.4&flash=0');
    expect(holdRes.ok).toBe(true);
    const hold = await holdRes.json();
    expect(hold.distance).toBe(1.4);
    expect(hold.views).toEqual([[4.0, false], [4.1, false]]);
    expect(hold.direct).toBe(true);
    expect(hold.warning).toBe(160);

    // 4. Find less warning (/api/my-flashes)
    const myRes = await coachFetch('/api/my-flashes?match=match-1&round=0&release=3.20');
    expect(myRes.ok).toBe(true);
    const my = await myRes.json();
    const improve = globalThis.fetch.mock.calls.find(([url]) => String(url).includes('/coach/flash/improve'));
    expect(JSON.parse(improve[1].body).grade_id).toBe('r1-u1');
    expect(my.choices[0].observer).toBe('Raze');
    expect(my.choices[0].warning).toBe(180);
    expect(my.choices).toHaveLength(1);
    expect(my.choices[0].better).toBe(true);
    expect(my.choices[0].kind).toBe('underhand');
  });

  it('splits wide Sage Barrier Orb walls into 4 blocks and marks a segment broken_at when a player walks through it', async () => {
    const doc = sampleReplayDoc();
    // Wide 9.4 m Sage wall centered at (1500, 1000, 200) running along Y (yaw=0 -> segments at y=648, 883, 1118, 1353)
    doc.utility = [
      { t: 11000, end: 51000, kind: 'wall', agent: 'Sage', x: 1500, y: 1000, z: 200, radius: 940, yaw: 0 },
    ];
    // Player walks directly through the second segment (1500, 883) at t=14500 (rel 4.5 s)
    doc.tracks['p-me'] = [
      [14000, 1200, 883, 200, 0, 0, 0],
      [14500, 1500, 883, 200, 0, 0, 0],
      [15000, 1800, 883, 200, 0, 0, 0],
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const round = await (await coachFetch('/api/replays/match-1/rounds/0?world=1')).json();
    const walls = round.utility.filter((u) => u.kind === 'wall');
    expect(walls).toHaveLength(4);
    const broken = walls.filter((w) => w.broken_at != null);
    const intact = walls.filter((w) => w.broken_at == null);
    expect(broken).toHaveLength(1);
    expect(broken[0].broken_at).toBeCloseTo(4.35, 1);
    expect(intact).toHaveLength(3);
  });

  it('parses Source standing camera poses via sourceCamera', () => {
    const cam = sourceCamera('100,200,0,15,-90,90');
    expect(cam.eye[0]).toBeCloseTo(2.54, 4);
    expect(cam.eye[1]).toBeCloseTo(-5.08, 4);
    expect(cam.eye[2]).toBeCloseTo(64 * 0.0254, 4);
    expect(cam.angles).toEqual([90, -15]);
    expect(cam.verticalFov).toBeCloseTo(73.7398, 2);
    expect(() => sourceCamera('bad')).toThrow();
  });

  it('serves cloud CS2 replays, multi-round bundles, and 404 tactical grid fallback without a Local Node', async () => {
    const cs2Bundle = {
      game: 'cs2',
      map: 'de_mirage',
      players: { p1: { name: 'Matt', team: 'CT' } },
      rounds: [
        { round: 0, tracks: { p1: [[0, 1, 2, 0, 90, 0, 0]] }, kills: [] },
        { round: 1, tracks: { p1: [[0, 5, 6, 0, 180, 0, 0]] }, kills: [{ t: 10, killer: 'p1', victim: 'p2' }] },
      ],
    };
    configureCoachBridge({
      getToken: () => '',
      gameId: 'cs2',
      localNodeUrl: '',
      maps: [],
      matches: [{ match_id: 'abc12345~de_mirage-full', public_id: 'abc12345~de_mirage-full', map_id: 'de_mirage' }],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/public/matches/abc12345~de_mirage-full/replay?game_id=cs2')) {
        return Promise.resolve(new Response(JSON.stringify(cs2Bundle), { status: 200 }));
      }
      if (s.includes('/coach/public/matches/abc12345~de_mirage-full?game_id=cs2')) {
        return Promise.resolve(
          new Response(JSON.stringify({ match: { match_id: 'de_mirage-full', map_id: 'de_mirage' } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    // Cloud single/multi-round replay resolves cleanly without localNodeUrl
    const r0Res = await coachFetch('/api/viewer-rounds/abc12345~de_mirage-full');
    expect(r0Res.ok).toBe(true);
    const r0 = await r0Res.json();
    expect(r0.map).toBe('de_mirage');
    expect(r0.rounds).toEqual([
      { n: 0, id: 'abc12345~de_mirage-full::r0' },
      { n: 1, id: 'abc12345~de_mirage-full::r1' },
    ]);

    // Secondary round in bundle loads from cached cloud replay
    const r1Res = await coachFetch('/api/viewer-rounds/abc12345~de_mirage-full::r1');
    expect(r1Res.ok).toBe(true);
    const r1 = await r1Res.json();
    expect(r1.round).toBe(1);
    expect(r1.kills).toHaveLength(1);

    // Missing BSP map returns clean 404 (not 503) so cs2-viewer renders the 3D tactical grid floor
    const mapRes = await coachFetch('/api/cs2-maps/de_mirage');
    expect(mapRes.status).toBe(404);

    // Missing local radar returns 404 (not 503)
    const radarRes = await coachFetch('/api/csgo-radar/de_mirage');
    expect(radarRes.status).toBe(404);
  });

  it('infers Source start/end defaults, survives offline local node fetch errors, and preserves localNodeUrl on prefetch', async () => {
    const cs2Doc = {
      game: 'cs2',
      map: 'de_mirage',
      players: { p1: { name: 'Matt', team: 'CT' } },
      tracks: { p1: [[4.5, 1, 2, 0, 90, 0, 0], [32.25, 3, 4, 0, 90, 0, 0]] },
    };
    configureCoachBridge({
      getToken: () => '',
      gameId: 'cs2',
      localNodeUrl: 'http://127.0.0.1:8765',
      maps: [],
      matches: [{ match_id: 'offline-m1', public_id: 'offline-m1', map_id: 'de_mirage' }],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.startsWith('http://127.0.0.1:8765/')) {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      if (s.includes('/coach/public/matches/offline-m1/replay?game_id=cs2')) {
        return Promise.resolve(new Response(JSON.stringify(cs2Doc), { status: 200 }));
      }
      if (s.includes('/coach/public/matches/offline-m1?game_id=cs2')) {
        return Promise.resolve(new Response(JSON.stringify({ match: { match_id: 'offline-m1', map_id: 'de_mirage' } }), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    // Offline local node gracefully falls back to 404 for map geometry instead of throwing
    const mapRes = await coachFetch('/api/cs2-maps/de_mirage');
    expect(mapRes.status).toBe(404);

    // Offline local node gracefully returns 503 for /api/viewer-rounds listing
    const listRes = await coachFetch('/api/viewer-rounds');
    expect(listRes.status).toBe(503);

    // Cloud Source round defaults start/end from track timestamps
    const roundRes = await coachFetch('/api/viewer-rounds/offline-m1');
    expect(roundRes.ok).toBe(true);
    const round = await roundRes.json();
    expect(round.start).toBe(4.5);
    expect(round.end).toBe(32.25);

    // Prefetch preserves configured localNodeUrl rather than wiping it
    prefetchCoach3DSession({ token: '', gameId: 'cs2', maps: [], matchId: 'offline-m1' });
    const listAfter = await coachFetch('/api/viewer-rounds');
    expect(listAfter.status).toBe(503);
  });

  it('uses oriented-box wall breakage (no false breaks when hugging or wall-boosting) and infers missing Vyse wall yaw', async () => {
    const doc = sampleReplayDoc();
    doc.players['p-me'].agent = 'Sage';
    doc.players['p-mate'].agent = 'Vyse';
    // Wall block at (1500, 1000, z=0), normal along +X (yaw=0), span along Y.
    // 1) p-me hugs the outside face (x=1405 -> normal dist 95 cm) and later stands ON TOP of the wall (z=400).
    // 2) p-foe walks straight through segment 2 at (1500, 1260) at t=14000 (rel 4.0 s).
    // 3) Vyse casts a Shear wall at (2200, 1000) with no yaw field while facing yaw=135.
    doc.tracks['p-me'] = [
      [10000, 1200, 1000, 100, 0, 0],
      [12000, 1405, 1000, 100, 0, 0], // hugging outside face -> must NOT break
      [13000, 1500, 1000, 400, 0, 0], // boosted on top of wall -> must NOT break
      [16000, 1500, 1000, 400, 0, 0],
    ];
    doc.tracks['p-foe'] = [
      [10000, 2000, 1260, 100, 180, 0],
      [14000, 1510, 1260, 100, 180, 0], // passes straight through block 2 interior -> MUST break
      [16000, 1200, 1260, 100, 180, 0],
    ];
    doc.tracks['p-mate'] = [
      [10000, 2100, 1000, 100, 135, 0],
      [12500, 2120, 1000, 100, 135, 0],
      [16000, 2120, 1000, 100, 135, 0],
    ];
    doc.utility = [
      { t: 10500, end: 40000, kind: 'wall', agent: 'Sage', x: 1500, y: 1000, z: 0, radius: 200, yaw: 0 },
      { t: 10500, end: 40000, kind: 'wall', agent: 'Sage', x: 1500, y: 1260, z: 0, radius: 200, yaw: 0 },
      { t: 12500, end: 22000, kind: 'wall', agent: 'Vyse', x: 2200, y: 1000, z: 0, radius: 320 },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const res = await coachFetch('/api/replays/match-1/rounds/0?world=1');
    expect(res.ok).toBe(true);
    const round = await res.json();
    const walls = round.utility.filter((u) => u.kind === 'wall');
    expect(walls).toHaveLength(3);
    // Block 1 (hugged & boosted on): remains intact
    expect(walls[0].broken_at).toBeNull();
    // Block 2 (walked straight through at rel 4.0 s): marked broken right before pass-through
    expect(walls[1].broken_at).toBeCloseTo(3.85, 2);
    // Vyse wall without yaw: inferred from Vyse player's aim yaw (135 deg)
    expect(walls[2].yaw).toBe(135);
  });

  it('infers VALORANT crouch state from crouched shots and smooth -20 cm dips, and drops null-weapon non-bullet shots', async () => {
    const doc = sampleReplayDoc();
    doc.tracks['p-me'] = [
      [10000, 1000, 1000, 1000, 0, 0, 0],
      [10200, 1000, 1000, 990, 0, 0, 0],
      [10400, 1000, 1000, 980, 0, 0, 0], // crouched -20 cm -> shot.z = 980 + 58 = 1038
      [10600, 1000, 1000, 980, 0, 0, 0],
      [10800, 1000, 1000, 1000, 0, 0, 0], // stood back up
      [11200, 1000, 1000, 1000, 0, 0, 0],
      [11350, 1000, 1000, 990, 0, 0, 120], // smooth crouch dip without shots
      [11500, 1000, 1000, 980, 0, 0, 100],
      [11800, 1000, 1000, 980, 0, 0, 0],
      [12000, 1000, 1000, 1000, 0, 0, 0], // recovered back to 1000
    ];
    doc.shots = [
      { t: 10400, puuid: 'p-me', x: 1000, y: 1000, z: 1038, yaw: 0, pitch: 0, weapon: 'Vandal' },
      { t: 10900, puuid: 'p-me', x: 1000, y: 1000, z: 1000, yaw: 0, pitch: 0, weapon: null }, // non-bullet trigger: must be dropped
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const s = String(url);
      if (s.includes('/coach/matches/match-1/replay')) {
        return Promise.resolve(new Response(JSON.stringify(doc), { status: 200 }));
      }
      if (s.includes('/coach/matches/match-1')) {
        return Promise.resolve(new Response(JSON.stringify(sampleMatchRec()), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const res = await coachFetch('/api/replays/match-1/rounds/0?world=1');
    expect(res.ok).toBe(true);
    const round = await res.json();

    // Null-weapon non-bullet shot filtered out; real Vandal shot retained
    expect(round.shots).toHaveLength(1);
    expect(round.shots[0][10]).toBe('Vandal');

    // Standing row has duck=0; crouched-shot row (t=0.4s) & smooth-dip row (t=1.5s) have duck ~= 1
    const tr = round.tracks['p-me'];
    expect(tr[0][6]).toBe(0);
    expect(tr[2][6]).toBeGreaterThanOrEqual(0.9);
    expect(tr[4][6]).toBe(0);
    expect(tr[7][6]).toBeGreaterThanOrEqual(0.9);
  });
});
