import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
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
import { BlindAbPanel } from '../frontend/src/components/BlindAbPanel.tsx';
import { createDomHarness, type FakeElement, type FakeNode, type MountedHarness } from './domHarness.ts';

let harness: MountedHarness | null = null;

afterEach(async () => {
  if (harness) {
    await harness.unmount();
    harness = null;
  }
});

function makeRecipe(id: string, name: string, contrast: number, wbA: number): RecipeV1 {
  return RecipeV1Schema.parse({
    ...STARTER_RECIPES[0],
    id,
    name,
    look: {
      ...STARTER_RECIPES[0].look,
      contrast,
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
  it('deterministically schedules all unordered pairs and deduplicates identical fingerprints', () => {
    const rA = makeRecipe('alpha-id', 'Alpha Look', 1, 2);
    const rB = makeRecipe('beta-id', 'Beta Look', -1, -2);
    const rC = makeRecipe('gamma-id', 'Gamma Look', 2, 0);
    // Exact same canonical recipe as rA with a different ID/name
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
    expect(serialized).not.toContain('wasSwapped');

    // Canvas renderer helper still resolves exact left/right RecipeV1 objects
    const sides = resolveTrialSides(trial);
    expect(fingerprintRecipe(sides.left)).toBe(trial.leftFingerprint);
    expect(fingerprintRecipe(sides.right)).toBe(trial.rightFingerprint);
  });

  it('supports idempotent duplicate vote recording and safe localStorage serialization', () => {
    const rA = makeRecipe('a', 'Alpha', 1, 0);
    const rB = makeRecipe('b', 'Beta', -1, 0);
    const round = createBlindRound([rA, rB], { seed: 'storage-test' });
    const trial = round.trials[0];

    const vote = createBlindVote(trial, 'left', { reasonTags: ['warmth', 'skin', 'skin'], durationMs: 1420 });
    expect(vote.reasonTags).toEqual(['skin', 'warmth']);

    const list1 = recordBlindVote([], vote);
    // Exact retry is idempotent
    const list2 = recordBlindVote(list1, vote);
    expect(list2).toBe(list1);

    // Conflicting outcome for same trialId throws
    const conflict = createBlindVote(trial, 'right');
    expect(() => recordBlindVote(list1, conflict)).toThrow(/already recorded/);

    // Serialization round-trip + malformed JSON resilience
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
    const fpTop = fingerprintRecipe(rTop);
    const fpMid = fingerprintRecipe(rMid);
    const fpLow = fingerprintRecipe(rLow);
    const trueOrder: Record<string, number> = { [fpTop]: 3, [fpMid]: 2, [fpLow]: 1 };

    // 0 decisive votes -> insufficient
    const emptySummary = fitBradleyTerry([], participants);
    expect(emptySummary.status).toBe('insufficient');

    // 1 round (3 votes, 2 comparisons per look < 5) -> leaning
    const round0 = createBlindRound(participants, { seed: 'bt-sim', roundIndex: 0 });
    const earlyVotes: BlindVote[] = round0.trials.map((trial) => {
      const outcome = trueOrder[trial.leftFingerprint] > trueOrder[trial.rightFingerprint] ? 'left' : 'right';
      return createBlindVote(trial, outcome, { reasonTags: ['contrast'] });
    });
    const leaningSummary = fitBradleyTerry(earlyVotes, participants);
    expect(leaningSummary.status).toBe('leaning');
    expect(leaningSummary.rankings[0].fingerprint).toBe(fpTop);
    expect(leaningSummary.rankings[0].lowConfidence).toBe(true);

    // 12 rounds (36 decisive votes, 24 comparisons per look) -> separated with clear lead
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
    expect(sepSummary.rankings.map((row) => row.fingerprint)).toEqual([fpTop, fpMid, fpLow]);
    expect(sepSummary.rankings[0].elo).toBeGreaterThan(sepSummary.rankings[1].elo);
    expect(sepSummary.rankings[1].elo).toBeGreaterThan(sepSummary.rankings[2].elo);
    expect(sepSummary.rankings[0].confidenceLabel).toBe('clear lead');
    expect(sepSummary.rankings[0].wilsonLow).toBeGreaterThan(sepSummary.rankings[1].wilsonHigh);
    expect(sepSummary.rankings[0].reasonTagCounts).toEqual({ skin: 24 });

    // Wilson interval edge sanity
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 1 });
    const ci = wilsonInterval(8, 10);
    expect(ci.low).toBeGreaterThan(0.45);
    expect(ci.high).toBeLessThan(0.96);
    expect(classifyLightingBucket({ ev100: 13.5 })).toBe('daylight_bright');
    expect(classifyLightingBucket({ flashFired: true })).toBe('night_flash');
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

    // Setup state shows recipe names for selection
    expect(harness.container.textContent).toContain('Crimson Sunset Recipe');
    expect(harness.container.textContent).toContain('Glacier Mist Recipe');

    // Start Blind Round
    await harness.clickButton('Start Blind Round');

    // STRICT BLIND DOM INTEGRITY CHECK during voting
    const allDomContent = collectAllDomStrings(harness.container).join('\n');
    expect(allDomContent).toContain('Look A');
    expect(allDomContent).toContain('Look B');
    expect(allDomContent).not.toContain('Crimson Sunset Recipe');
    expect(allDomContent).not.toContain('Glacier Mist Recipe');
    expect(allDomContent).not.toContain('unique-slug-one');
    expect(allDomContent).not.toContain('unique-slug-two');
    expect(allDomContent).not.toContain(fingerprintRecipe(r1));
    expect(allDomContent).not.toContain(fingerprintRecipe(r2));
    expect(allDomContent).not.toContain('wasSwapped');

    // Verify both canvases exist with strict Look A / Look B aria-labels
    const canvases = harness.findByTag('CANVAS');
    expect(canvases).toHaveLength(2);
    expect(canvases[0].getAttribute('aria-label')).toBe('Look A');
    expect(canvases[1].getAttribute('aria-label')).toBe('Look B');

    // Toggle a reason tag and vote Pick A -> round finishes and reveals results
    await harness.clickButton('warmth');
    await harness.clickButton('Pick A');

    // Results screen now reveals recipe names & Bradley-Terry ranking
    const resultsText = harness.container.textContent;
    expect(resultsText).toContain('Blind A/B Results');
    expect(resultsText).toContain('Crimson Sunset Recipe');
    expect(resultsText).toContain('Glacier Mist Recipe');
    expect(resultsText).toContain('warmth (1)');

    // Load Winner into Editor callback fires cleanly
    await harness.clickButton('Load Winner into Editor');
    expect(loadedWinners).toHaveLength(1);
    expect([r1.id, r2.id]).toContain(loadedWinners[0].id);
  });
});
