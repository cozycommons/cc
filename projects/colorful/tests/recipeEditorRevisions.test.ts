import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { colorfulBridge as localBridge } from '../local/bridge.ts';
import { RecipeEditor } from '../frontend/src/components/RecipeEditor.tsx';
import { StudioPreview } from '../frontend/src/components/StudioPreview.tsx';
import type { RecipeRevision, StoredRecipe } from '../frontend/src/bridgeTypes.ts';
import { STARTER_RECIPES, fingerprintRecipe, type RecipeV1 } from '../src/core/recipeV1.ts';
import { createDomHarness, type MountedHarness } from './domHarness.ts';

let harness: MountedHarness | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  if (harness) {
    await harness.unmount();
    harness = null;
  }
});

function baseSavedRecipe(): { readonly recipe: RecipeV1; readonly saved: StoredRecipe } {
  const recipe: RecipeV1 = {
    ...STARTER_RECIPES[0],
    id: 'local-rev-test',
    name: 'Valid Base Draft',
    look: {
      ...STARTER_RECIPES[0].look,
      contrast: 2,
      exposureBias: 0.3,
      grain: 'Weak',
    },
    wb: {
      mode: 'Daylight',
      kelvin: null,
      shift: { a: 2, g: -1 },
    },
  };
  return {
    recipe,
    saved: {
      id: recipe.id,
      recipe,
      fingerprint: fingerprintRecipe(recipe),
      source: 'local',
      revisionCount: 7,
      shareToken: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-07T00:00:00.000Z',
    },
  };
}

function buildAstraMalformedRevisions(base: RecipeV1): readonly unknown[] {
  const clone = () => structuredClone(base) as unknown as Record<string, unknown>;

  // 1. Missing wb.shift -> Zod default normalizes to { a: 0, g: 0 }
  const missingShift = clone();
  delete (missingShift.wb as Record<string, unknown>).shift;
  missingShift.name = 'Missing Shift Normalized';

  // 2. wb.shift: {} -> Zod default normalizes to { a: 0, g: 0 } (zero NaN)
  const emptyShift = clone();
  (emptyShift.wb as Record<string, unknown>).shift = {};
  emptyShift.name = 'Empty Shift Normalized';

  // 3. Missing look.exposureBias -> Zod default normalizes to 0 (no toFixed throw)
  const missingExposure = clone();
  delete (missingExposure.look as Record<string, unknown>).exposureBias;
  missingExposure.name = 'Missing Exposure Normalized';

  // 4. camera: "unknown" -> MUST be rejected (never hits CAMERAS["unknown"].brand)
  const unknownCamera = clone();
  unknownCamera.camera = 'unknown';
  unknownCamera.name = 'Unknown Camera Rejected';

  // 5. look.exposureBias: "0" (string) -> MUST be rejected (never hits v.toFixed)
  const stringExposure = clone();
  (stringExposure.look as Record<string, unknown>).exposureBias = '0';
  stringExposure.name = 'String Exposure Rejected';

  // 6. look.grain: 123 (number) -> MUST be rejected (never hits grain.startsWith in preview)
  const numericGrain = clone();
  (numericGrain.look as Record<string, unknown>).grain = 123;
  numericGrain.name = 'Numeric Grain Rejected';

  const fp = fingerprintRecipe(base);
  const mkRev = (num: number, recipe: unknown, note: string) => ({
    id: `${base.id}-${num}`,
    recipeId: base.id,
    revisionNumber: num,
    fingerprint: fp,
    note,
    recipe,
    createdAt: `2026-01-0${num}T00:00:00.000Z`,
  });

  return [
    mkRev(6, numericGrain, 'numeric grain'),
    mkRev(5, stringExposure, 'string exposureBias'),
    mkRev(4, unknownCamera, 'unknown camera'),
    mkRev(3, missingExposure, 'missing exposureBias'),
    mkRev(2, emptyShift, 'empty wb.shift'),
    mkRev(1, missingShift, 'missing wb.shift'),
  ];
}

function StudioHarness({
  initialRecipe,
  saved,
  listRevisions,
  onDraftChange,
  onNotify,
}: {
  readonly initialRecipe: RecipeV1;
  readonly saved: StoredRecipe;
  readonly listRevisions: (id: string) => Promise<readonly RecipeRevision[]>;
  readonly onDraftChange: (next: RecipeV1) => void;
  readonly onNotify: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<RecipeV1>(initialRecipe);
  return React.createElement(
    'div',
    null,
    React.createElement(StudioPreview, { recipe: draft, onNotify }),
    React.createElement(RecipeEditor, {
      recipe: draft,
      signedIn: true,
      canShare: false,
      saved,
      onRevoke: async () => {},
      saving: false,
      onChange: (next) => {
        setDraft(next);
        onDraftChange(next);
      },
      onSave: () => {},
      onSaveTranslated: () => {},
      onDuplicate: () => {},
      onShare: async () => {},
      onNotify,
      listRevisions,
    }),
  );
}

describe('P1 regression: malformed revisions safely normalize or reject across bridge + RecipeEditor + StudioPreview', () => {
  it('filters invalid Astra variants and normalizes sparse variants through local/bridge.ts + Load revision without crashing or rendering NaN', async () => {
    const { recipe, saved } = baseSavedRecipe();
    const rawRevisions = buildAstraMalformedRevisions(recipe);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ revisions: rawRevisions })),
    );

    harness = createDomHarness({ confirmResult: true });
    const drafts: RecipeV1[] = [];
    const notices: string[] = [];

    await harness.render(
      React.createElement(StudioHarness, {
        initialRecipe: recipe,
        saved,
        listRevisions: (id) => localBridge.listRevisions(id),
        onDraftChange: (next) => drafts.push(next),
        onNotify: (msg) => notices.push(msg),
      }),
    );

    // Open revision history via real local/bridge.ts -> fetch
    await harness.clickButton(/Revision History/);

    // Invalid variants (camera:"unknown", exposureBias:"0", grain:123) were dropped by bridge
    const textAfterOpen = harness.container.textContent;
    expect(textAfterOpen).not.toContain('Unknown Camera Rejected');
    expect(textAfterOpen).not.toContain('String Exposure Rejected');
    expect(textAfterOpen).not.toContain('Numeric Grain Rejected');

    // Sparse variants (missing wb.shift, wb.shift:{}, missing exposureBias) survived normalized
    expect(textAfterOpen).toContain('Missing Shift Normalized');
    expect(textAfterOpen).toContain('Empty Shift Normalized');
    expect(textAfterOpen).toContain('Missing Exposure Normalized');

    // Click Load revision for each surviving normalized revision and verify StudioPreview + RecipeEditor never crash or render NaN
    for (const revNum of [1, 2, 3]) {
      await harness.clickButton(`Load revision ${revNum}`);
      const renderedText = harness.container.textContent;
      expect(renderedText).not.toContain('NaN');
      expect(renderedText).toMatch(/rv1:[0-9a-f]{16}/);
    }

    expect(drafts).toHaveLength(3);
    // Rev 1 (missing wb.shift) normalized to { a: 0, g: 0 }
    expect(drafts[0].wb.shift).toEqual({ a: 0, g: 0 });
    // Rev 2 (wb.shift: {}) normalized to { a: 0, g: 0 }
    expect(drafts[1].wb.shift).toEqual({ a: 0, g: 0 });
    // Rev 3 (missing exposureBias) normalized to 0
    expect(drafts[2].look.exposureBias).toBe(0);
    expect(drafts[2].look.grain).toBe('Weak');
    expect(notices.at(-1)).toContain('Loaded revision 3');
  });

  it('guards RecipeEditor directly when unvalidated Astra revisions bypass the bridge, surfacing inline notice and preserving draft', async () => {
    const { recipe, saved } = baseSavedRecipe();
    const rawRevisions = buildAstraMalformedRevisions(recipe);

    harness = createDomHarness({ confirmResult: true });
    const drafts: RecipeV1[] = [];
    const notices: string[] = [];

    // Bypass bridge entirely and return raw malformed Astra objects straight into RecipeEditor
    await harness.render(
      React.createElement(StudioHarness, {
        initialRecipe: recipe,
        saved,
        listRevisions: async () => rawRevisions as readonly RecipeRevision[],
        onDraftChange: (next) => drafts.push(next),
        onNotify: (msg) => notices.push(msg),
      }),
    );

    await harness.clickButton(/Revision History/);

    // RecipeEditor's RevisionHistory itself dropped the 3 invalid mutations and showed inline alert
    const alerts = harness.findAlerts().map((el) => el.textContent);
    expect(alerts.some((msg) => msg.includes('Skipped 3 invalid saved revisions'))).toBe(true);
    expect(harness.container.textContent).not.toContain('Unknown Camera Rejected');
    expect(harness.container.textContent).not.toContain('String Exposure Rejected');
    expect(harness.container.textContent).not.toContain('Numeric Grain Rejected');

    // Draft stayed untouched before clicking Load
    expect(drafts).toHaveLength(0);

    // Loading a normalized sparse revision succeeds cleanly with zero NaN
    await harness.clickButton('Load revision 2');
    expect(drafts).toHaveLength(1);
    expect(drafts[0].wb.shift).toEqual({ a: 0, g: 0 });
    expect(harness.container.textContent).not.toContain('NaN');
  });

  it('handles an all-invalid revision list without crashing or mutating current draft', async () => {
    const { recipe, saved } = baseSavedRecipe();
    const onlyBad = buildAstraMalformedRevisions(recipe).slice(0, 3); // numeric grain, string exposure, unknown camera

    harness = createDomHarness({ confirmResult: true });
    const drafts: RecipeV1[] = [];

    await harness.render(
      React.createElement(StudioHarness, {
        initialRecipe: recipe,
        saved,
        listRevisions: async () => onlyBad as readonly RecipeRevision[],
        onDraftChange: (next) => drafts.push(next),
        onNotify: () => {},
      }),
    );

    await harness.clickButton(/Revision History/);

    expect(harness.container.textContent).toContain('No revisions available.');
    expect(harness.container.textContent).toContain('Skipped 3 invalid saved revisions');
    expect(harness.findButtons(/Load revision/)).toHaveLength(0);
    expect(drafts).toHaveLength(0);
  });
});
