import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { STARTER_RECIPES, fingerprintRecipe, type RecipeV1 } from '../src/core/recipeV1.ts';
import { createColorfulRouter, routeWorkerRequest } from '../src/router.ts';
import {
  ColorfulService,
  MAX_COLLECTIONS_PER_USER,
  MAX_RECIPES_PER_USER,
  MAX_REVISION_NUMBER,
  MAX_REVISIONS_PER_RECIPE,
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

  it('prunes recipe revisions to MAX_REVISIONS_PER_RECIPE while preserving monotonic revisionCount', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const totalSaves = MAX_REVISIONS_PER_RECIPE + 5;
    for (let i = 1; i <= totalSaves; i++) {
      const res = await h.req('/api/colorful/recipes', {
        method: 'POST',
        userId: USER_A,
        role: 'member',
        body: {
          recipe: { ...STARTER_RECIPES[0], id: 'bounded-rev', name: `Rev ${i}` },
          note: `save-${i}`,
        },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recipe: { revisionCount: number } };
      expect(body.recipe.revisionCount).toBe(i);
    }

    const rowCount = h.db
      .prepare('SELECT COUNT(*) AS count FROM recipe_revisions WHERE user_id = ? AND recipe_id = ?')
      .get(USER_A, 'bounded-rev') as { count: number };
    expect(rowCount.count).toBe(MAX_REVISIONS_PER_RECIPE);

    const revRes = await h.req('/api/colorful/recipes/bounded-rev/revisions', {
      userId: USER_A,
      role: 'member',
    });
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as { revisions: { revisionNumber: number; note: string }[] };
    expect(revBody.revisions).toHaveLength(MAX_REVISIONS_PER_RECIPE);
    expect(revBody.revisions[0].revisionNumber).toBe(totalSaves);
    expect(revBody.revisions[0].note).toBe(`save-${totalSaves}`);
    expect(revBody.revisions[MAX_REVISIONS_PER_RECIPE - 1].revisionNumber).toBe(totalSaves - MAX_REVISIONS_PER_RECIPE + 1);
  });

  it('rejects revision counter overflow before mutating recipe or history', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const baseRecipe: RecipeV1 = { ...STARTER_RECIPES[0], id: 'overflow-rev', name: 'Original' };
    expect(
      (await h.req('/api/colorful/recipes', {
        method: 'POST',
        userId: USER_A,
        role: 'member',
        body: { recipe: baseRecipe, note: 'v1' },
      })).status,
    ).toBe(200);

    h.db
      .prepare('UPDATE recipe_revisions SET revision_number = ? WHERE user_id = ? AND recipe_id = ?')
      .run(MAX_REVISION_NUMBER, USER_A, 'overflow-rev');

    const rejected = await h.req('/api/colorful/recipes', {
      method: 'POST',
      userId: USER_A,
      role: 'member',
      body: { recipe: { ...baseRecipe, name: 'Should Not Save' }, note: 'overflow' },
    });
    expect(rejected.status).toBe(409);

    const getRes = await h.req('/api/colorful/recipes/overflow-rev', { userId: USER_A, role: 'member' });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { recipe: { recipe: { name: string }; revisionCount: number } };
    expect(getBody.recipe.recipe.name).toBe('Original');
    expect(getBody.recipe.revisionCount).toBe(MAX_REVISION_NUMBER);
  });

  it('caps new collections per user while allowing updates at the limit and isolates per user', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const saveCol = (userId: string, id: string, name = id) =>
      h.req('/api/colorful/collections', {
        method: 'POST',
        userId,
        role: 'member',
        body: { id, name, recipeIds: [] },
      });

    for (let i = 0; i < MAX_COLLECTIONS_PER_USER; i++) {
      expect((await saveCol(USER_A, `col-${i}`)).status).toBe(200);
    }

    const rejected = await saveCol(USER_A, 'col-extra');
    expect(rejected.status).toBe(409);
    expect(await rejected.text()).toContain('Collection limit');

    // Updating an existing collection at the cap succeeds, and another user is unaffected
    expect((await saveCol(USER_A, 'col-0', 'Updated Col 0')).status).toBe(200);
    expect((await saveCol(USER_B, 'col-extra')).status).toBe(200);
  });

  it('skips corrupt DB rows in recipes, revisions, shares, and collections instead of throwing 500', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const goodRecipe: RecipeV1 = { ...STARTER_RECIPES[0], id: 'good-row', name: 'Healthy Look' };
    expect(
      (await h.req('/api/colorful/recipes', {
        method: 'POST',
        userId: USER_A,
        role: 'member',
        body: { recipe: goodRecipe, note: 'good-v1' },
      })).status,
    ).toBe(200);

    // Inject corrupt recipe rows (invalid JSON + mismatched ID + bad camera)
    h.db.prepare(
      `INSERT INTO recipes (user_id, id, name, camera, fingerprint, recipe_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(USER_A, 'corrupt-json', 'Broken', 'ricoh-gr4', 'rv1:0000000000000000', '{not-json', '2026-12-28T12:00:00Z', '2026-12-28T12:00:00Z');
    h.db.prepare(
      `INSERT INTO recipes (user_id, id, name, camera, fingerprint, recipe_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(USER_A, 'corrupt-schema', 'BadCam', 'unknown-cam', 'rv1:0000000000000000', JSON.stringify({ ...goodRecipe, id: 'corrupt-schema', camera: 'unknown-cam' }), '2026-12-28T12:00:00Z', '2026-12-28T12:00:00Z');

    // Inject share token pointing at corrupt recipe row
    const badToken = 'a'.repeat(48);
    h.db.prepare(
      'INSERT INTO recipe_shares (token, user_id, recipe_id, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
    ).run(badToken, USER_A, 'corrupt-json', '2026-12-28T12:00:00Z');

    // Inject corrupt revision under good-row
    h.db.prepare(
      `INSERT INTO recipe_revisions (id, user_id, recipe_id, revision_number, fingerprint, note, recipe_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('bad-rev-1', USER_A, 'good-row', 2, 'rv1:0000000000000000', 'corrupt', '{bad', '2026-12-28T12:05:00Z');

    // Inject corrupt collection JSON
    h.db.prepare(
      `INSERT INTO collections (user_id, id, name, description, recipe_ids_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(USER_A, 'corrupt-col', 'Corrupt Col', '', '{not-json', '2026-12-28T12:00:00Z', '2026-12-28T12:00:00Z');

    const listRes = await h.req('/api/colorful/recipes', { userId: USER_A, role: 'member' });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { recipes: { id: string }[] };
    expect(listBody.recipes.some((r) => r.id === 'good-row')).toBe(true);
    expect(listBody.recipes.some((r) => r.id === 'corrupt-json' || r.id === 'corrupt-schema')).toBe(false);

    expect((await h.req('/api/colorful/recipes/corrupt-json', { userId: USER_A, role: 'member' })).status).toBe(404);
    expect((await h.req('/api/colorful/recipes/corrupt-schema', { userId: USER_A, role: 'member' })).status).toBe(404);
    expect((await h.req(`/api/colorful/shared/${badToken}`, { role: 'public' })).status).toBe(404);

    const revRes = await h.req('/api/colorful/recipes/good-row/revisions', { userId: USER_A, role: 'member' });
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as { revisions: { revisionNumber: number; note: string }[] };
    expect(revBody.revisions).toHaveLength(1);
    expect(revBody.revisions[0].note).toBe('good-v1');

    const colRes = await h.req('/api/colorful/collections', { userId: USER_A, role: 'member' });
    expect(colRes.status).toBe(200);
    const colBody = (await colRes.json()) as { collections: { id: string; recipeIds: string[] }[] };
    expect(colBody.collections).toEqual([
      expect.objectContaining({ id: 'corrupt-col', recipeIds: [] }),
    ]);
  });

  it('prunes strictly to MAX_REVISIONS_PER_RECIPE even when a legacy revision row has NULL id', async () => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const baseRecipe: RecipeV1 = { ...STARTER_RECIPES[0], id: 'null-id-rev', name: 'Base' };
    for (let i = 1; i <= MAX_REVISIONS_PER_RECIPE; i++) {
      expect(
        (await h.req('/api/colorful/recipes', {
          method: 'POST',
          userId: USER_A,
          role: 'member',
          body: { recipe: { ...baseRecipe, name: `Rev ${i}` }, note: `n-${i}` },
        })).status,
      ).toBe(200);
    }

    // Corrupt revision 50's TEXT PRIMARY KEY to NULL (permitted by SQLite)
    h.db
      .prepare('UPDATE recipe_revisions SET id = NULL WHERE user_id = ? AND recipe_id = ? AND revision_number = ?')
      .run(USER_A, 'null-id-rev', MAX_REVISIONS_PER_RECIPE);

    for (let i = 1; i <= 5; i++) {
      expect(
        (await h.req('/api/colorful/recipes', {
          method: 'POST',
          userId: USER_A,
          role: 'member',
          body: { recipe: { ...baseRecipe, name: `Extra ${i}` }, note: `extra-${i}` },
        })).status,
      ).toBe(200);
    }

    const rowCount = h.db
      .prepare('SELECT COUNT(*) AS count FROM recipe_revisions WHERE user_id = ? AND recipe_id = ?')
      .get(USER_A, 'null-id-rev') as { count: number };
    expect(rowCount.count).toBe(MAX_REVISIONS_PER_RECIPE);
  });

  it.each([
    { label: 'zero revision', values: [0] },
    { label: 'negative alongside valid', values: [-1, 3] },
    { label: 'float alongside valid', values: [1.5, 3] },
    { label: 'text alongside valid', values: ['bad', 3] },
    { label: 'at MAX_REVISION_NUMBER', values: [MAX_REVISION_NUMBER] },
    { label: 'extreme 64-bit integer', values: ['9007199254740993'] },
  ])('fails closed (409) without mutating recipe when stored revision_number has $label', async ({ values }) => {
    const h = createTestHarness();
    cleanups.push(h.close);

    const baseRecipe: RecipeV1 = { ...STARTER_RECIPES[0], id: 'corrupt-counter', name: 'Untouched' };
    expect(
      (await h.req('/api/colorful/recipes', {
        method: 'POST',
        userId: USER_A,
        role: 'member',
        body: { recipe: baseRecipe, note: 'seed' },
      })).status,
    ).toBe(200);

    h.db.prepare('DELETE FROM recipe_revisions WHERE user_id = ? AND recipe_id = ?').run(USER_A, 'corrupt-counter');
    const serialized = JSON.stringify(baseRecipe);
    for (let idx = 0; idx < values.length; idx++) {
      const val = values[idx];
      if (val === '9007199254740993') {
        h.db.exec(
          `INSERT INTO recipe_revisions (id, user_id, recipe_id, revision_number, fingerprint, note, recipe_json, created_at)
           VALUES ('bad-${idx}', '${USER_A}', 'corrupt-counter', 9007199254740993, '${fingerprintRecipe(baseRecipe)}', 'corrupt', '${serialized.replaceAll("'", "''")}', '2026-12-28T12:00:00Z')`,
        );
      } else {
        h.db.prepare(
          `INSERT INTO recipe_revisions (id, user_id, recipe_id, revision_number, fingerprint, note, recipe_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(`bad-${idx}`, USER_A, 'corrupt-counter', val, fingerprintRecipe(baseRecipe), 'corrupt', serialized, '2026-12-28T12:00:00Z');
      }
    }

    const rejected = await h.req('/api/colorful/recipes', {
      method: 'POST',
      userId: USER_A,
      role: 'member',
      body: { recipe: { ...baseRecipe, name: 'Should Not Overwrite' }, note: 'blocked' },
    });
    expect(rejected.status).toBe(409);

    const storedRow = h.db
      .prepare('SELECT name FROM recipes WHERE user_id = ? AND id = ?')
      .get(USER_A, 'corrupt-counter') as { name: string };
    expect(storedRow.name).toBe('Untouched');
  });
});
