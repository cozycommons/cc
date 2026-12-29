import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { STARTER_RECIPES, fingerprintRecipe, type RecipeV1 } from '../src/core/recipeV1.ts';
import { createColorfulRouter, routeWorkerRequest } from '../src/router.ts';
import {
  ColorfulService,
  MAX_RECIPES_PER_USER,
  colorfulIndexes,
  colorfulSchema,
  type SqlStorageAdapter,
} from '../src/storage.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

function createTestHarness() {
  const db = new DatabaseSync(':memory:');
  db.exec(colorfulSchema);
  for (const idx of colorfulIndexes) {
    db.exec(idx);
  }

  const adapter: SqlStorageAdapter = {
    query<T>(sql: string, ...bindings: SQLInputValue[]) {
      return db.prepare(sql).all(...bindings) as T[];
    },
    transaction<T>(callback: () => T) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = callback();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };

  let clock = Date.parse('2026-12-28T12:00:00Z');
  const service = new ColorfulService(adapter, () => {
    clock += 1000;
    return clock;
  });
  const handle = createColorfulRouter(service);

  const req = (
    path: string,
    options: { method?: string; userId?: string; role?: string; body?: unknown } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (options.userId) headers['X-Commons-App-User'] = options.userId;
    if (options.role) headers['X-Commons-App-Role'] = options.role;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    return handle(
      new Request(`https://colorful.cozycommons.dev${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      }),
    );
  };

  return { db, req, handle, close: () => db.close() };
}

describe('Colorful Worker & SQLite DO CRUD, revisions, sharing, and auth isolation', () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('allows anonymous starter listing and health, but fails closed (401) on anonymous mutations', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const health = await h.req('/api/colorful/health', { role: 'public' });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: 'ok',
      mode: 'hosted',
      user_id: null,
      role: 'public',
    });

    const list = await h.req('/api/colorful/recipes', { role: 'public' });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { recipes: { id: string }[]; signedIn: boolean };
    expect(listBody.signedIn).toBe(false);
    expect(listBody.recipes).toHaveLength(3);

    const anonWrite = await h.req('/api/colorful/recipes', {
      method: 'POST',
      role: 'public',
      body: { recipe: STARTER_RECIPES[0] },
    });
    expect(anonWrite.status).toBe(401);

    // Malformed UUID also fails closed
    const badUuidWrite = await h.req('/api/colorful/recipes', {
      method: 'POST',
      userId: 'not-a-uuid',
      role: 'member',
      body: { recipe: STARTER_RECIPES[0] },
    });
    expect(badUuidWrite.status).toBe(401);
  });

  it('enforces strict per-user isolation across recipes, revisions, collections, and share tokens', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const customRecipe: RecipeV1 = {
      ...STARTER_RECIPES[0],
      id: 'user-a-daylight',
      name: 'Morning Walk Positive',
      look: { ...STARTER_RECIPES[0].look, saturation: 2 },
    };

    // User A saves v1 and v2
    const save1 = await h.req('/api/colorful/recipes', {
      method: 'POST',
      userId: USER_A,
      role: 'member',
      body: { recipe: customRecipe, note: 'Initial dial-in' },
    });
    expect(save1.status).toBe(200);
    const saved1 = (await save1.json()) as { recipe: { fingerprint: string; revisionCount: number } };
    expect(saved1.recipe.fingerprint).toBe(fingerprintRecipe(customRecipe));
    expect(saved1.recipe.revisionCount).toBe(1);

    const updatedRecipe: RecipeV1 = {
      ...customRecipe,
      look: { ...customRecipe.look, contrast: 2 },
    };
    const save2 = await h.req('/api/colorful/recipes', {
      method: 'POST',
      userId: USER_A,
      role: 'member',
      body: { recipe: updatedRecipe, note: 'Added punch' },
    });
    expect(save2.status).toBe(200);

    const revRes = await h.req('/api/colorful/recipes/user-a-daylight/revisions', {
      userId: USER_A,
      role: 'member',
    });
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as { revisions: { revisionNumber: number; note: string }[] };
    expect(revBody.revisions).toHaveLength(2);
    expect(revBody.revisions[0].revisionNumber).toBe(2);
    expect(revBody.revisions[0].note).toBe('Added punch');

    // User B cannot see, read, revise, share, or delete User A's recipe
    const bList = await h.req('/api/colorful/recipes', { userId: USER_B, role: 'member' });
    const bListBody = (await bList.json()) as { recipes: { id: string }[] };
    expect(bListBody.recipes.some((r) => r.id === 'user-a-daylight')).toBe(false);

    const bGet = await h.req('/api/colorful/recipes/user-a-daylight', { userId: USER_B, role: 'member' });
    expect(bGet.status).toBe(404);

    const bDelete = await h.req('/api/colorful/recipes/user-a-daylight', {
      method: 'DELETE',
      userId: USER_B,
      role: 'member',
    });
    expect(bDelete.status).toBe(404);

    const bShare = await h.req('/api/colorful/recipes/user-a-daylight/share', {
      method: 'POST',
      userId: USER_B,
      role: 'member',
    });
    expect(bShare.status).toBe(404);

    // User A creates an explicit share token
    const aShare = await h.req('/api/colorful/recipes/user-a-daylight/share', {
      method: 'POST',
      userId: USER_A,
      role: 'member',
    });
    expect(aShare.status).toBe(200);
    const shareBody = (await aShare.json()) as { token: string; shareUrl: string };
    expect(shareBody.token).toMatch(/^[0-9a-f]{48}$/);

    // Public visitor can read the shared recipe without leaking owner user_id
    const publicRead = await h.req(`/api/colorful/shared/${shareBody.token}`, { role: 'public' });
    expect(publicRead.status).toBe(200);
    const sharedText = await publicRead.text();
    expect(sharedText).not.toContain(USER_A);
    const sharedJson = JSON.parse(sharedText) as { shared: { fingerprint: string; recipe: RecipeV1 } };
    expect(sharedJson.shared.fingerprint).toBe(fingerprintRecipe(updatedRecipe));

    // User A revokes share token -> public read immediately becomes 404
    const revoke = await h.req('/api/colorful/recipes/user-a-daylight/share', {
      method: 'DELETE',
      userId: USER_A,
      role: 'member',
    });
    expect(revoke.status).toBe(200);

    const afterRevoke = await h.req(`/api/colorful/shared/${shareBody.token}`, { role: 'public' });
    expect(afterRevoke.status).toBe(404);

    // Collections are owner-scoped too
    const saveCol = await h.req('/api/colorful/collections', {
      method: 'POST',
      userId: USER_A,
      role: 'member',
      body: { name: 'Daylight Set', recipeIds: ['user-a-daylight'] },
    });
    expect(saveCol.status).toBe(200);
    const bCols = await h.req('/api/colorful/collections', { userId: USER_B, role: 'member' });
    expect((await bCols.json()) as { collections: unknown[] }).toEqual({ collections: [] });
  });

  it.each(['', '/share', '/revisions'])('rejects malformed recipe ID encoding on %s', async suffix => {
    const h = createTestHarness();
    cleanups.push(h.close);
    const result = await h.req(`/api/colorful/recipes/%zz${suffix}`, { userId: USER_A, role: 'member' });
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ detail: 'Invalid recipe ID encoding' });
  });

  it('checks declared size first and cancels oversized UTF-8 streams without reading to EOF', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);
    const limit = 256 * 1024;
    const headers = { 'X-Commons-App-User': USER_A, 'X-Commons-App-Role': 'member' };
    const url = 'https://colorful.cozycommons.dev/api/colorful/collections';
    const declared = new Request(url, {
      method: 'POST', headers: { ...headers, 'Content-Length': String(limit + 1) }, body: '{}',
    });
    expect((await h.handle(declared)).status).toBe(413);
    expect(declared.bodyUsed).toBe(false);
    let cancelled = false;
    let pulls = 0;
    const init = {
      method: 'POST', headers, duplex: 'half',
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (pulls === 1) controller.enqueue(new TextEncoder().encode('é'.repeat(limit / 2)));
          else if (pulls === 2) controller.enqueue(Uint8Array.of(32));
          else controller.error(new Error('Read beyond limit'));
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }),
    };
    expect((await h.handle(new Request(url, init))).status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);
    const exact = JSON.stringify({ name: 'test' }).padEnd(limit);
    expect((await h.handle(new Request(url, { method: 'POST', headers, body: exact }))).status).toBe(200);
  });

  it('caps new recipes per user while allowing updates at the limit', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);
    const save = (userId: string, id: string) => h.req('/api/colorful/recipes', {
      method: 'POST', userId, role: 'member', body: { recipe: { ...STARTER_RECIPES[0], id } },
    });
    for (let i = 0; i < MAX_RECIPES_PER_USER; i++) {
      expect((await save(USER_A, `test-${i}`)).status).toBe(200);
    }
    const rejected = await save(USER_A, 'extra');
    expect(rejected.status).toBe(409);
    expect(await rejected.text()).toContain('Library limit');
    expect((await save(USER_A, 'test-0')).status).toBe(200);
    expect((await save(USER_B, 'extra')).status).toBe(200);
  });

  it('blocks /_admin/* routes and serves /health on the Worker entrypoint', async () => {
    const deps = {
      fetchAssets: async () => new Response('spa'),
      fetchDo: async () => new Response('do'),
    };

    const health = await routeWorkerRequest(new Request('https://colorful.cozycommons.dev/health'), deps);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, app: 'colorful' });

    const admin = await routeWorkerRequest(new Request('https://colorful.cozycommons.dev/_admin/export'), deps);
    expect(admin.status).toBe(404);
  });
});
