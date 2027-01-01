import { afterEach, describe, expect, it, vi } from 'vitest';
import { colorfulBridge as hosted } from '../frontend/src/bridge.ts';
import { colorfulBridge as local } from '../local/bridge.ts';
import { STARTER_RECIPES } from '../src/core/recipeV1.ts';

afterEach(() => vi.unstubAllGlobals());

describe('library bridges', () => {
  it('propagates hosted load failures and distinguishes an empty list', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ detail: 'Try later' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ recipes: [] })));
    await expect(hosted.listRecipes()).rejects.toThrow('Try later');
    await expect(hosted.listRecipes()).resolves.toEqual([]);
  });

  it.each([hosted, local])('loads revisions and revokes shares through the $mode API', async bridge => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ revisions: [] }))
      .mockResolvedValueOnce(Response.json({ revoked: true }));
    vi.stubGlobal('fetch', fetch);
    const base = bridge.mode === 'local' ? '/api/local' : '/api/colorful';
    await bridge.listRevisions('a/b');
    await bridge.revokeShare('a/b');
    expect(fetch.mock.calls[0][0]).toBe(`${base}/recipes/a%2Fb/revisions`);
    expect(fetch.mock.calls[1][0]).toBe(`${base}/recipes/a%2Fb/share`);
    expect(fetch.mock.calls[1][1].method).toBe('DELETE');
  });

  it('keeps local revisions together, reports offline fallback and surfaces failed saves', async () => {
    const cache = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: {
      getItem: (key: string) => cache.get(key) ?? null,
      setItem: (key: string, value: string) => cache.set(key, value),
    } });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')));
    const recipe = { ...STARTER_RECIPES[0], id: 'offline' };
    await local.saveRecipe(recipe, 'First');
    await local.saveRecipe({ ...recipe, name: 'New' });
    const warn = vi.fn();
    expect((await local.listRecipes(warn))[0].revisionCount).toBe(2);
    expect(warn).toHaveBeenCalledOnce();
    const revisions = await local.listRevisions(recipe.id);
    expect(revisions.map(r => r.revisionNumber)).toEqual([2, 1]);
    expect(revisions[1]).toMatchObject({ note: 'First', recipe });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({}, { status: 500 })));
    await expect(local.saveRecipe(recipe)).rejects.toThrow('500');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')));
    window.localStorage.setItem = () => { throw new Error('Quota exceeded'); };
    await expect(local.saveRecipe(recipe)).rejects.toThrow('Quota exceeded');
    expect(await local.listRevisions(recipe.id)).toEqual(revisions);
  });

  it('merges starter recipes alongside server-saved recipes when local loopback is connected', async () => {
    const saved = {
      id: 'local-custom-1',
      recipe: { ...STARTER_RECIPES[0], id: 'local-custom-1', name: 'Local Custom' },
      fingerprint: 'rv1:0000000000000000',
      source: 'local',
      revisionCount: 1,
      shareToken: null,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
    };
    const starterOverride = {
      ...saved,
      id: STARTER_RECIPES[0].id,
      recipe: { ...STARTER_RECIPES[0], name: 'Overridden Starter' },
    };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ recipes: [] }))
      .mockResolvedValueOnce(Response.json({ recipes: [saved, starterOverride] })));

    const warn = vi.fn();
    const emptyServer = await local.listRecipes(warn);
    expect(warn).not.toHaveBeenCalled();
    expect(emptyServer.map(item => item.id)).toEqual(STARTER_RECIPES.map(r => r.id));

    const merged = await local.listRecipes(warn);
    expect(merged.map(item => item.id)).toEqual([
      'local-custom-1',
      STARTER_RECIPES[0].id,
      ...STARTER_RECIPES.slice(1).map(r => r.id),
    ]);
    expect(merged[1].recipe.name).toBe('Overridden Starter');
  });

  it.each([hosted, local])('normalizes sparse revisions and drops malformed revisions at the $mode bridge boundary', async bridge => {
    const base = { ...STARTER_RECIPES[0], id: 'rev-guard' };
    const missingShift = structuredClone(base) as unknown as Record<string, unknown>;
    delete (missingShift.wb as Record<string, unknown>).shift;
    const emptyShift = structuredClone(base) as unknown as Record<string, unknown>;
    (emptyShift.wb as Record<string, unknown>).shift = {};
    const missingExposure = structuredClone(base) as unknown as Record<string, unknown>;
    delete (missingExposure.look as Record<string, unknown>).exposureBias;
    const badCamera = { ...base, camera: 'unknown' };
    const badExposure = { ...base, look: { ...base.look, exposureBias: '0' } };
    const badGrain = { ...base, look: { ...base.look, grain: 123 } };

    const rawRevisions = [
      { id: 'rev-guard-6', recipeId: 'rev-guard', revisionNumber: 6, fingerprint: 'rv1:0000000000000000', note: 'bad grain', recipe: badGrain, createdAt: '2026-01-06T00:00:00.000Z' },
      { id: 'rev-guard-5', recipeId: 'rev-guard', revisionNumber: 5, fingerprint: 'rv1:0000000000000000', note: 'bad exp', recipe: badExposure, createdAt: '2026-01-05T00:00:00.000Z' },
      { id: 'rev-guard-4', recipeId: 'rev-guard', revisionNumber: 4, fingerprint: 'rv1:0000000000000000', note: 'bad cam', recipe: badCamera, createdAt: '2026-01-04T00:00:00.000Z' },
      { id: 'rev-guard-3', recipeId: 'rev-guard', revisionNumber: 3, fingerprint: 'rv1:0000000000000000', note: 'missing exp', recipe: missingExposure, createdAt: '2026-01-03T00:00:00.000Z' },
      { id: 'rev-guard-2', recipeId: 'rev-guard', revisionNumber: 2, fingerprint: 'rv1:0000000000000000', note: 'empty shift', recipe: emptyShift, createdAt: '2026-01-02T00:00:00.000Z' },
      { id: 'rev-guard-1', recipeId: 'rev-guard', revisionNumber: 1, fingerprint: 'rv1:0000000000000000', note: 'missing shift', recipe: missingShift, createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ revisions: rawRevisions })));

    const revisions = await bridge.listRevisions('rev-guard');
    expect(revisions.map(r => r.revisionNumber)).toEqual([3, 2, 1]);
    expect(revisions[0].recipe.look.exposureBias).toBe(0);
    expect(revisions[1].recipe.wb.shift).toEqual({ a: 0, g: 0 });
    expect(revisions[2].recipe.wb.shift).toEqual({ a: 0, g: 0 });
  });
});
