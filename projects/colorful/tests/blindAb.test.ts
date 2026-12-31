import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLIND_AB_STORAGE_KEY,
  classifyLightingBucket,
  createBlindRound,
  createBlindVote,
  deserializeBlindVotes,
  fitBradleyTerry,
  getBlindTrialView,
  loadBlindVotes,
  recordBlindVote,
  renderIdentityKey,
  resolveTrialSides,
  saveBlindVotes,
  serializeBlindVotes,
  wilsonInterval,
  type BlindVote,
} from '../src/core/blindAb.ts';
import {
  RecipeV1Schema,
  STARTER_RECIPES,
  fingerprintRecipe,
  type RecipeV1,
} from '../src/core/recipeV1.ts';
import type { StoredRecipe } from '../frontend/src/bridgeTypes.ts';
import { App } from '../frontend/src/App.tsx';
import { BlindAbPanel } from '../frontend/src/components/BlindAbPanel.tsx';
import { createDomHarness, type FakeElement, type FakeNode, type MountedHarness } from './domHarness.ts';

let harness: MountedHarness | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  if (harness) {
    await harness.unmount();
    harness = null;
  }
});

function makeRecipe(
  id: string,
  name: string,
  contrast: number,
  wbA: number,
  exposureBias = 0,
): RecipeV1 {
  return RecipeV1Schema.parse({
    ...STARTER_RECIPES[0],
    id,
    name,
    look: {
      ...STARTER_RECIPES[0].look,
      contrast,
      exposureBias,
    },
    wb: {
      ...STARTER_RECIPES[0].wb,
      shift: { a: wbA, g: 0 },
    },
  });
}

function toStored(recipes: readonly RecipeV1[]): StoredRecipe[] {
  const now = '2026-01-01T00:00:00.000Z';
  return recipes.map((recipe) => ({
    id: recipe.id,
    recipe,
    fingerprint: fingerprintRecipe(recipe),
    source: 'local',
    revisionCount: 1,
    shareToken: null,
    createdAt: now,
    updatedAt: now,
  }));
}

function collectAllDomStrings(root: FakeNode): string[] {
  const out: string[] = [];
  const walk = (node: FakeNode) => {
    if (node.nodeType === 3 && node.textContent) {
      out.push(node.textContent);
    }
    if ('attributes' in node && (node as FakeElement).attributes instanceof Map) {
      for (const [attrName, attrVal] of (node as FakeElement).attributes.entries()) {
        out.push(`${attrName}=${attrVal}`);
      }
    }
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(root);
  return out;
}

describe('Client-side Blind A/B engine (blindAb.ts)', () => {
  it('deterministically schedules all unordered pairs and deduplicates identical render identities', () => {
    const rA = makeRecipe('alpha-id', 'Alpha Look', 1, 2);
    const rB = makeRecipe('beta-id', 'Beta Look', -1, -2);
    const rC = makeRecipe('gamma-id', 'Gamma Look', 2, 0);
    // Exact same rendering parameters as rA with a different ID/name
    const rADupe = makeRecipe('alpha-dupe', 'Alpha Copy', 1, 2);

    const round1 = createBlindRound([rA, rB, rC, rADupe], {
      seed: 'deterministic-seed-42',
      lightingBucket: 'daylight_bright',
    });
    const round2 = createBlindRound([rC, rA, rB], {
      seed: 'deterministic-seed-42',
      lightingBucket: 'daylight_bright',
    });

    expect(round1.participants).toHaveLength(3);
    expect(round1.trials).toHaveLength(3);
    expect(round1.trials.map((t) => t.trialId)).toEqual(round2.trials.map((t) => t.trialId));
    expect(round1.trials.map((t) => t.wasSwapped)).toEqual(round2.trials.map((t) => t.wasSwapped));
    expect(round1.trials.map((t) => t.leftFingerprint)).toEqual(
      round2.trials.map((t) => t.leftFingerprint),
    );

    // Rejects <2 or >6 unique recipes
    expect(() => createBlindRound([rA, rADupe])).toThrow(/between 2 and 6/);
    const seven = Array.from({ length: 7 }, (_, i) => makeRecipe(`r-${i}`, `Recipe ${i}`, i - 3, i - 3));
    expect(() => createBlindRound(seven)).toThrow(/between 2 and 6/);
  });

  it('keeps visually distinct GR IV recipes (exposureBias 0 vs +1 EV) separate even when portable rv1: fingerprint matches', () => {
    const baseEv0 = makeRecipe('gr4-ev0', 'GR4 Base 0 EV', 1, 2, 0);
    const pushEv1 = makeRecipe('gr4-ev1', 'GR4 Push +1 EV', 1, 2, 1);

    // Portable rv1: fingerprint intentionally stays untouched and identical
    expect(fingerprintRecipe(baseEv0)).toBe(fingerprintRecipe(pushEv1));
    // Full renderIdentityKey distinguishes them
    expect(renderIdentityKey(baseEv0)).not.toBe(renderIdentityKey(pushEv1));

    const round = createBlindRound([baseEv0, pushEv1], { seed: 'exposure-diff-seed' });
    expect(round.participants).toHaveLength(2);
    expect(round.trials).toHaveLength(1);
    expect(round.trials[0].leftFingerprint).not.toBe(round.trials[0].rightFingerprint);

    const vote = createBlindVote(round.trials[0], 'left');
    const summary = fitBradleyTerry([vote], round.participants);
    expect(summary.rankings).toHaveLength(2);
    expect(summary.winnerId).toBe(round.trials[0].leftFingerprint);
  });

  it('maintains ~50% swap-rate symmetry across seeds using an independent swap hash domain', () => {
    const rA = makeRecipe('a', 'Look Alpha', 1, 1);
    const rB = makeRecipe('b', 'Look Beta', -1, -1);

    let swapped = 0;
    const totalTrials = 200;
    for (let i = 0; i < totalTrials; i += 1) {
      const round = createBlindRound([rA, rB], { seed: `seed-${i}` });
      const trial = round.trials[0];
      if (trial.wasSwapped) swapped += 1;
    }

    const ratio = swapped / totalTrials;
    expect(ratio).toBeGreaterThan(0.38);
    expect(ratio).toBeLessThan(0.62);
  });

  it('enforces strict blind invariant in getBlindTrialView (zero recipe leaks)', () => {
    const rA = makeRecipe('secret-id-alpha', 'Secret Alpha Recipe', 2, 4);
    const rB = makeRecipe('secret-id-beta', 'Secret Beta Recipe', -2, -4);
    const round = createBlindRound([rA, rB], { seed: 'opaque-check', lightingBucket: 'shade_overcast' });
    const trial = round.trials[0];

    const view = getBlindTrialView(trial);
    expect(Object.keys(view).sort()).toEqual(['index', 'lightingBucket', 'total', 'trialId']);

    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain('Secret Alpha');
    expect(serialized).not.toContain('Secret Beta');
    expect(serialized).not.toContain('secret-id-alpha');
    expect(serialized).not.toContain('secret-id-beta');
    expect(serialized).not.toContain(fingerprintRecipe(rA));
    expect(serialized).not.toContain(fingerprintRecipe(rB));
    expect(serialized).not.toContain(renderIdentityKey(rA));
    expect(serialized).not.toContain(renderIdentityKey(rB));
    expect(serialized).not.toContain('wasSwapped');

    // Canvas renderer helper still resolves exact left/right RecipeV1 objects
    const sides = resolveTrialSides(trial);
    expect(renderIdentityKey(sides.left)).toBe(trial.leftFingerprint);
    expect(renderIdentityKey(sides.right)).toBe(trial.rightFingerprint);
  });

  it('supports idempotent duplicate vote recording and safe localStorage serialization', () => {
    const rA = makeRecipe('a', 'Alpha', 1, 0);
    const rB = makeRecipe('b', 'Beta', -1, 0);
    const round = createBlindRound([rA, rB], { seed: 'storage-test' });
    const trial = round.trials[0];

    const vote = createBlindVote(trial, 'left', { reasonTags: ['warmth', 'skin', 'skin'], durationMs: 1420 });
    expect(vote.reasonTags).toEqual(['skin', 'warmth']);

    const list1 = recordBlindVote([], vote);
    const list2 = recordBlindVote(list1, vote);
    expect(list2).toBe(list1);

    const conflict = createBlindVote(trial, 'right');
    expect(() => recordBlindVote(list1, conflict)).toThrow(/already recorded/);

    const encoded = serializeBlindVotes(list1);
    expect(deserializeBlindVotes(encoded)).toEqual(list1);
    expect(deserializeBlindVotes('not valid json {')).toEqual([]);
    expect(deserializeBlindVotes(JSON.stringify({ version: 1, votes: [{ bad: true }, vote] }))).toEqual([vote]);

    const fakeMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => fakeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { fakeMap.set(k, v); },
      removeItem: (k: string) => { fakeMap.delete(k); },
      clear: () => { fakeMap.clear(); },
      key: () => null,
      length: 0,
    } as Storage;

    expect(saveBlindVotes(list1, fakeStorage)).toBe(true);
    expect(fakeMap.has(BLIND_AB_STORAGE_KEY)).toBe(true);
    expect(loadBlindVotes(fakeStorage)).toEqual(list1);
  });

  it('recovers true preference ordering with Bradley-Terry and distinguishes insufficient, leaning, and separated', () => {
    const rTop = makeRecipe('top', 'Top Look', 2, 3);
    const rMid = makeRecipe('mid', 'Mid Look', 0, 0);
    const rLow = makeRecipe('low', 'Low Look', -2, -3);
    const participants = [rTop, rMid, rLow];
    const keyTop = renderIdentityKey(rTop);
    const keyMid = renderIdentityKey(rMid);
    const keyLow = renderIdentityKey(rLow);
    const trueOrder: Record<string, number> = { [keyTop]: 3, [keyMid]: 2, [keyLow]: 1 };

    const emptySummary = fitBradleyTerry([], participants);
    expect(emptySummary.status).toBe('insufficient');
    expect(emptySummary.winnerId).toBeNull();
    expect(emptySummary.hasClearLeader).toBe(false);

    const round0 = createBlindRound(participants, { seed: 'bt-sim', roundIndex: 0 });
    const earlyVotes: BlindVote[] = round0.trials.map((trial) => {
      const outcome = trueOrder[trial.leftFingerprint] > trueOrder[trial.rightFingerprint] ? 'left' : 'right';
      return createBlindVote(trial, outcome, { reasonTags: ['contrast'] });
    });
    const leaningSummary = fitBradleyTerry(earlyVotes, participants);
    expect(leaningSummary.status).toBe('leaning');
    expect(leaningSummary.connected).toBe(true);
    expect(leaningSummary.rankings[0].fingerprint).toBe(keyTop);
    expect(leaningSummary.rankings[0].lowConfidence).toBe(true);
    expect(leaningSummary.winnerId).toBe(keyTop);

    const manyVotes: BlindVote[] = [];
    for (let r = 0; r < 12; r += 1) {
      const round = createBlindRound(participants, { seed: 'bt-sim', roundIndex: r });
      for (const trial of round.trials) {
        const outcome = trueOrder[trial.leftFingerprint] > trueOrder[trial.rightFingerprint] ? 'left' : 'right';
        manyVotes.push(createBlindVote(trial, outcome, { reasonTags: ['skin'] }));
      }
    }

    const sepSummary = fitBradleyTerry(manyVotes, participants);
    expect(sepSummary.status).toBe('separated');
    expect(sepSummary.connected).toBe(true);
    expect(sepSummary.hasClearLeader).toBe(true);
    expect(sepSummary.winnerId).toBe(keyTop);
    expect(sepSummary.rankings.map((row) => row.fingerprint)).toEqual([keyTop, keyMid, keyLow]);
    expect(sepSummary.rankings[0].elo).toBeGreaterThan(sepSummary.rankings[1].elo);
    expect(sepSummary.rankings[1].elo).toBeGreaterThan(sepSummary.rankings[2].elo);
    expect(sepSummary.rankings[0].confidenceLabel).toBe('clear lead');
    expect(sepSummary.rankings[0].wilsonLow).toBeGreaterThan(sepSummary.rankings[1].wilsonHigh);
    expect(sepSummary.rankings[0].reasonTagCounts).toEqual({ skin: 24 });

    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 1 });
    const ci = wilsonInterval(8, 10);
    expect(ci.low).toBeGreaterThan(0.45);
    expect(ci.high).toBeLessThan(0.96);
    expect(classifyLightingBucket({ ev100: 13.5 })).toBe('daylight_bright');
    expect(classifyLightingBucket({ flashFired: true })).toBe('night_flash');
  });

  it('never declares a winner or separated lead on all-skipped, all-tie, or disconnected comparison graphs', () => {
    const rA = makeRecipe('a', 'Look A', 2, 2);
    const rB = makeRecipe('b', 'Look B', -2, -2);
    const rC = makeRecipe('c', 'Look C', 1, -1);
    const rD = makeRecipe('d', 'Look D', -1, 1);

    // 1. All-skipped single comparison -> insufficient, no winner
    const skipRound = createBlindRound([rA, rB], { seed: 'skip-only' });
    const skipSummary = fitBradleyTerry(
      [createBlindVote(skipRound.trials[0], 'skip')],
      skipRound.participants,
    );
    expect(skipSummary.status).toBe('insufficient');
    expect(skipSummary.winnerId).toBeNull();
    expect(skipSummary.hasClearLeader).toBe(false);
    expect(skipSummary.rankings.every((row) => row.confidenceLabel === 'insufficient')).toBe(true);

    // 2. 8 pure ties -> overall insufficient AND every row 'insufficient' (never 'leaning')
    const tieVotes: BlindVote[] = [];
    for (let i = 0; i < 8; i += 1) {
      const r = createBlindRound([rA, rB], { seed: 'ties-only', roundIndex: i });
      tieVotes.push(createBlindVote(r.trials[0], 'tie'));
    }
    const tieSummary = fitBradleyTerry(tieVotes, [rA, rB]);
    expect(tieSummary.status).toBe('insufficient');
    expect(tieSummary.winnerId).toBeNull();
    expect(tieSummary.rankings.every((row) => row.confidenceLabel === 'insufficient')).toBe(true);

    // 3. Disconnected graph: 12 A-over-B wins + 12 C/D ties with NO edges linking {A,B} to {C,D}
    const keyA = renderIdentityKey(rA);
    const disconnectedVotes: BlindVote[] = [];
    for (let i = 0; i < 12; i += 1) {
      const ab = createBlindRound([rA, rB], { seed: 'disc-ab', roundIndex: i });
      const abOutcome = ab.trials[0].leftFingerprint === keyA ? 'left' : 'right';
      disconnectedVotes.push(createBlindVote(ab.trials[0], abOutcome));

      const cd = createBlindRound([rC, rD], { seed: 'disc-cd', roundIndex: i });
      disconnectedVotes.push(createBlindVote(cd.trials[0], 'tie'));
    }
    const discSummary = fitBradleyTerry(disconnectedVotes, [rA, rB, rC, rD]);
    expect(discSummary.connected).toBe(false);
    expect(discSummary.status).toBe('leaning'); // NEVER 'separated' when disconnected!
    expect(discSummary.hasClearLeader).toBe(false);
    expect(discSummary.rankings[0].confidenceLabel).toBe('leaning'); // NEVER 'clear lead'
    const rowC = discSummary.rankings.find((r) => r.fingerprint === renderIdentityKey(rC));
    const rowD = discSummary.rankings.find((r) => r.fingerprint === renderIdentityKey(rD));
    expect(rowC?.confidenceLabel).toBe('insufficient');
    expect(rowD?.confidenceLabel).toBe('insufficient');
  });

  it('hides Load Winner into Editor when the only blind comparison is skipped', async () => {
    const r1 = makeRecipe('skip-1', 'Skip One', 1, 1);
    const r2 = makeRecipe('skip-2', 'Skip Two', -1, -1);

    harness = createDomHarness();
    await harness.render(
      React.createElement(BlindAbPanel, {
        recipes: toStored([r1, r2]),
        initialSeed: 'skip-dom-seed',
        onLoadRecipe: () => {},
        onNotify: () => {},
      }),
    );

    await harness.clickButton('Start Blind Round');
    await harness.clickButton('Skip');

    expect(harness.container.textContent).toContain('Blind A/B Results');
    expect(harness.container.textContent).toContain('insufficient');
    expect(harness.findButtons('Load Winner into Editor')).toHaveLength(0);
  });

  it('renders BlindAbPanel with zero recipe names, IDs, or fingerprints in the DOM while voting', async () => {
    const r1 = makeRecipe('unique-slug-one', 'Crimson Sunset Recipe', 2, 4);
    const r2 = makeRecipe('unique-slug-two', 'Glacier Mist Recipe', -2, -4);
    const stored = toStored([r1, r2]);
    const loadedWinners: RecipeV1[] = [];

    harness = createDomHarness();
    await harness.render(
      React.createElement(BlindAbPanel, {
        recipes: stored,
        initialSeed: 'dom-blind-seed',
        onLoadRecipe: (recipe) => loadedWinners.push(recipe),
        onNotify: () => {},
      }),
    );

    expect(harness.container.textContent).toContain('Crimson Sunset Recipe');
    expect(harness.container.textContent).toContain('Glacier Mist Recipe');

    await harness.clickButton('Start Blind Round');

    const allDomContent = collectAllDomStrings(harness.container).join('\n');
    expect(allDomContent).toContain('Look A');
    expect(allDomContent).toContain('Look B');
    expect(allDomContent).not.toContain('Crimson Sunset Recipe');
    expect(allDomContent).not.toContain('Glacier Mist Recipe');
    expect(allDomContent).not.toContain('unique-slug-one');
    expect(allDomContent).not.toContain('unique-slug-two');
    expect(allDomContent).not.toContain(fingerprintRecipe(r1));
    expect(allDomContent).not.toContain(fingerprintRecipe(r2));
    expect(allDomContent).not.toContain(renderIdentityKey(r1));
    expect(allDomContent).not.toContain(renderIdentityKey(r2));
    expect(allDomContent).not.toContain('wasSwapped');

    const canvases = harness.findByTag('CANVAS');
    expect(canvases).toHaveLength(2);
    expect(canvases[0].getAttribute('aria-label')).toBe('Look A');
    expect(canvases[1].getAttribute('aria-label')).toBe('Look B');

    await harness.clickButton('warmth');
    await harness.clickButton('Pick A');

    const resultsText = harness.container.textContent;
    expect(resultsText).toContain('Blind A/B Results');
    expect(resultsText).toContain('Crimson Sunset Recipe');
    expect(resultsText).toContain('Glacier Mist Recipe');
    expect(resultsText).toContain('warmth (1)');

    await harness.clickButton('Load Winner into Editor');
    expect(loadedWinners).toHaveLength(1);
    expect([r1.id, r2.id]).toContain(loadedWinners[0].id);
  });

  it('maintains full-App blind integrity across complete round -> Load Winner -> return to Blind A/B -> new round', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/colorful/health')) {
          return Response.json({ user_id: null, role: 'public' });
        }
        return Response.json({ recipes: toStored(STARTER_RECIPES) });
      }),
    );

    harness = createDomHarness();
    let currentHref =
      'https://colorful.example/?view=studio&shared=demo&extra=starter-clean-daylight-positive#recipe=starter-clean-daylight-positive';
    const fakeLocation = {
      get href() {
        return currentHref;
      },
      get pathname() {
        return new URL(currentHref).pathname;
      },
      get search() {
        return new URL(currentHref).search;
      },
      get hash() {
        return new URL(currentHref).hash;
      },
    };
    harness.window.location = fakeLocation;
    harness.window.history = {
      state: null,
      replaceState(_state: unknown, _title: string, url: string | URL) {
        currentHref = String(url);
      },
    };

    await harness.render(React.createElement(App));
    // Flush bootstrap microtasks (shared=demo fails to resolve, leaving pendingShared active)
    await React.act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Navigate to Blind A/B tab and wait for lazy BlindAbPanel to mount
    await harness.clickButton('Blind A/B');
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Sign-in return_to in Blind view must be strictly /?view=blind (no extra params or #recipe= fragment)
    const signInInBlind = harness.findByTag('A').find((a) => (a.getAttribute('href') ?? '').includes('/_commons/login'));
    expect(signInInBlind?.getAttribute('href')).toBe(`/_commons/login?return_to=${encodeURIComponent('/?view=blind')}`);

    // Start round, cast 1 decisive vote, reveal early, and click Load Winner into Editor
    await harness.clickButton('Start Blind Round');
    await harness.clickButton('Pick A');
    await harness.clickButton('Reveal early');
    await harness.clickButton('Load Winner into Editor');

    // Back in Studio: global notice mentions winner, failed shared=demo cleared, URL & sign-in href track recipe=
    expect(harness.container.textContent).toContain('Loaded Blind A/B winner');
    expect(currentHref).toContain('recipe=');
    expect(currentHref).not.toContain('shared=');
    const signInAfterWinner = harness.findByTag('A').find((a) => (a.getAttribute('href') ?? '').includes('/_commons/login'));
    expect(signInAfterWinner?.getAttribute('href')).toContain(encodeURIComponent('?view=studio&recipe='));
    expect(signInAfterWinner?.getAttribute('href')).not.toContain('shared');

    // Return to Blind A/B and start a brand-new round
    await harness.clickButton('Blind A/B');
    await React.act(async () => {
      await Promise.resolve();
    });
    await harness.clickButton('Start Blind Round');

    // Full-App DOM (notices, sign-in href, buttons, aria-labels, text) MUST contain ZERO recipe identity!
    const fullAppDom = collectAllDomStrings(harness.container).join('\n');
    expect(fullAppDom).toContain('Look A');
    expect(fullAppDom).toContain('Look B');
    expect(fullAppDom).not.toContain('Loaded Blind A/B winner');
    expect(fullAppDom).not.toContain('recipe=');
    expect(fullAppDom).not.toContain('recipe%3D');
    for (const starter of STARTER_RECIPES) {
      expect(fullAppDom).not.toContain(starter.name);
      expect(fullAppDom).not.toContain(starter.id);
      expect(fullAppDom).not.toContain(fingerprintRecipe(starter));
      expect(fullAppDom).not.toContain(renderIdentityKey(starter));
    }

    // Leaving mid-vote directly to Studio immediately restores ?view=studio&recipe=... in sign-in return_to
    await harness.clickButton('Studio');
    const signInAfterLeave = harness.findByTag('A').find((a) => (a.getAttribute('href') ?? '').includes('/_commons/login'));
    expect(signInAfterLeave?.getAttribute('href')).toContain(encodeURIComponent('?view=studio&recipe='));
  });

  it('revokes pending photo object URL and suppresses late onerror notifications on unmount', async () => {
    const r1 = makeRecipe('u1', 'Look One', 1, 1);
    const r2 = makeRecipe('u2', 'Look Two', -1, -1);
    const notices: string[] = [];
    const revokedUrls: string[] = [];
    const errorHandlers: (() => void)[] = [];

    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    const prevImage = (globalThis as Record<string, unknown>).Image;
    URL.createObjectURL = () => 'blob:pending-blind-photo';
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    (globalThis as Record<string, unknown>).Image = class {
      onload: (() => void) | null = null;
      private _onerror: (() => void) | null = null;
      src = '';
      set onerror(fn: (() => void) | null) {
        this._onerror = fn;
        if (fn) errorHandlers.push(fn);
      }
      get onerror(): (() => void) | null {
        return this._onerror;
      }
    };

    try {
      harness = createDomHarness();
      await harness.render(
        React.createElement(BlindAbPanel, {
          recipes: toStored([r1, r2]),
          initialSeed: 'unmount-leak-seed',
          onLoadRecipe: () => {},
          onNotify: (msg) => notices.push(msg),
        }),
      );

      const fileInput = harness
        .findByTag('INPUT')
        .find((el) => el.type === 'file' || el.getAttribute('type') === 'file');
      expect(fileInput).toBeDefined();

      const fakeFile = {
        name: 'slow-photo.jpg',
        arrayBuffer: async () => new ArrayBuffer(8),
      };
      (fileInput as unknown as { files: unknown[] }).files = [fakeFile];

      await React.act(async () => {
        fileInput!.dispatchEvent({
          type: 'change',
          bubbles: true,
          cancelable: true,
          target: fileInput!,
          currentTarget: fileInput!,
          defaultPrevented: false,
          cancelBubble: false,
          returnValue: true,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
      });

      // Start button is disabled while local photo is decoding
      const startBtn = harness.findButtons(/Loading photo|Start Blind Round/)[0];
      expect(startBtn?.disabled).toBe(true);

      // Unmount while image decode is still pending
      await harness.unmount();
      harness = null;

      expect(revokedUrls).toContain('blob:pending-blind-photo');

      // Late onerror after unmount MUST NOT notify or throw
      expect(errorHandlers.length).toBeGreaterThan(0);
      for (const fn of errorHandlers) fn();
      expect(notices).toEqual([]);
    } finally {
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
      (globalThis as Record<string, unknown>).Image = prevImage;
    }
  });
});
