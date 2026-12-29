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
});
