import { z } from 'zod';
import {
  STARTER_RECIPES,
  fingerprintRecipe,
  validateRecipeV1,
  type RecipeFingerprint,
  type RecipeV1,
} from './core/recipeV1.ts';

export const MAX_RECIPES_PER_USER = 500;
export const MAX_REVISIONS_PER_RECIPE = 50;
export const MAX_REVISION_NUMBER = 1_000_000_000;
export const MAX_COLLECTIONS_PER_USER = 100;

export type SqlValue = string | number | null;

export interface SqlStorageAdapter {
  query<T extends Record<string, SqlValue>>(sql: string, ...bindings: SqlValue[]): T[];
  transaction<T>(callback: () => T): T;
}

export const colorfulSchema = `
CREATE TABLE IF NOT EXISTS recipes (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  camera TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  recipe_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS recipe_revisions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  recipe_id TEXT NOT NULL,
  revision_number INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  recipe_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipe_shares (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  recipe_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS collections (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  recipe_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);
`;

export const colorfulIndexes: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS idx_recipes_user_updated ON recipes(user_id, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_revisions_user_recipe ON recipe_revisions(user_id, recipe_id, revision_number DESC)',
  'CREATE INDEX IF NOT EXISTS idx_shares_user_recipe ON recipe_shares(user_id, recipe_id, revoked_at)',
  'CREATE INDEX IF NOT EXISTS idx_collections_user_updated ON collections(user_id, updated_at DESC)',
];

export interface StoredRecipeRecord {
  readonly id: string;
  readonly recipe: RecipeV1;
  readonly fingerprint: RecipeFingerprint;
  readonly source: 'starter' | 'user';
  readonly revisionCount: number;
  readonly shareToken: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RecipeRevisionRecord {
  readonly id: string;
  readonly recipeId: string;
  readonly revisionNumber: number;
  readonly fingerprint: RecipeFingerprint;
  readonly note: string;
  readonly recipe: RecipeV1;
  readonly createdAt: string;
}

export interface SharedRecipePayload {
  readonly token: string;
  readonly recipe: RecipeV1;
  readonly fingerprint: RecipeFingerprint;
  readonly sharedAt: string;
}

export interface CollectionRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly recipeIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

const CollectionInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300).optional().default(''),
  recipeIds: z.array(z.string().trim().min(1).max(80)).max(200).optional().default([]),
});

const SaveRecipeBodySchema = z.object({
  recipe: z.unknown(),
  note: z.string().max(240).optional().default(''),
});

type RecipeRow = {
  user_id: string;
  id: string;
  name: string;
  camera: string;
  fingerprint: string;
  recipe_json: string;
  created_at: string;
  updated_at: string;
  revision_count: number;
  share_token: string | null;
};

type RevisionRow = {
  id: string;
  recipe_id: string;
  revision_number: number;
  fingerprint: string;
  note: string;
  recipe_json: string;
  created_at: string;
};

type ShareLookupRow = {
  token: string;
  recipe_id: string;
  recipe_json: string;
  created_at: string;
};

type CollectionRow = {
  id: string;
  name: string;
  description: string;
  recipe_ids_json: string;
  created_at: string;
  updated_at: string;
};

function parseStoredRecipe(rawJson: string, expectedId?: string): RecipeV1 | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const checked = validateRecipeV1(parsed);
    if (!checked.ok) return null;
    if (expectedId !== undefined && checked.recipe.id !== expectedId) return null;
    return checked.recipe;
  } catch {
    return null;
  }
}

function safeRevisionNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= MAX_REVISION_NUMBER ? raw : null;
}

function safeRevisionCount(raw: unknown): number {
  return safeRevisionNumber(raw) ?? 1;
}

function randomShareToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function starterRecipeRecords(nowIso = '2026-01-01T00:00:00.000Z'): readonly StoredRecipeRecord[] {
  return STARTER_RECIPES.map((recipe) => ({
    id: recipe.id,
    recipe,
    fingerprint: fingerprintRecipe(recipe),
    source: 'starter',
    revisionCount: 1,
    shareToken: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  }));
}

export class ColorfulService {
  private readonly db: SqlStorageAdapter;
  private readonly now: () => number;

  constructor(db: SqlStorageAdapter, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  listRecipes(userId: string): readonly StoredRecipeRecord[] {
    const rows = this.db.query<RecipeRow>(
      `SELECT
         r.user_id, r.id, r.name, r.camera, r.fingerprint, r.recipe_json, r.created_at, r.updated_at,
         COALESCE((SELECT MAX(revision_number) FROM recipe_revisions rv WHERE rv.user_id = r.user_id AND rv.recipe_id = r.id), 1) AS revision_count,
         (SELECT s.token FROM recipe_shares s WHERE s.user_id = r.user_id AND s.recipe_id = r.id AND s.revoked_at IS NULL LIMIT 1) AS share_token
       FROM recipes r
       WHERE r.user_id = ?
       ORDER BY r.updated_at DESC, r.id ASC`,
      userId,
    );

    const records: StoredRecipeRecord[] = [];
    for (const row of rows) {
      const recipe = parseStoredRecipe(row.recipe_json, row.id);
      if (!recipe) continue;
      records.push({
        id: row.id,
        recipe,
        fingerprint: fingerprintRecipe(recipe),
        source: 'user',
        revisionCount: safeRevisionCount(row.revision_count),
        shareToken: row.share_token,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
    return records;
  }

  getRecipe(userId: string, recipeId: string): StoredRecipeRecord | null {
    const rows = this.db.query<RecipeRow>(
      `SELECT
         r.user_id, r.id, r.name, r.camera, r.fingerprint, r.recipe_json, r.created_at, r.updated_at,
         COALESCE((SELECT MAX(revision_number) FROM recipe_revisions rv WHERE rv.user_id = r.user_id AND rv.recipe_id = r.id), 1) AS revision_count,
         (SELECT s.token FROM recipe_shares s WHERE s.user_id = r.user_id AND s.recipe_id = r.id AND s.revoked_at IS NULL LIMIT 1) AS share_token
       FROM recipes r
       WHERE r.user_id = ? AND r.id = ?
       LIMIT 1`,
      userId,
      recipeId,
    );
    const row = rows[0];
    if (!row) return null;
    const recipe = parseStoredRecipe(row.recipe_json, row.id);
    if (!recipe) return null;
    return {
      id: row.id,
      recipe,
      fingerprint: fingerprintRecipe(recipe),
      source: 'user',
      revisionCount: safeRevisionCount(row.revision_count),
      shareToken: row.share_token,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  saveRecipe(userId: string, rawBody: unknown):
    | { readonly ok: true; readonly record: StoredRecipeRecord }
    | { readonly ok: false; readonly status: number; readonly errors: readonly string[] } {
    const bodyCheck = SaveRecipeBodySchema.safeParse(rawBody);
    const candidate = bodyCheck.success ? bodyCheck.data.recipe : rawBody;
    const note = bodyCheck.success ? bodyCheck.data.note : '';

    const validated = validateRecipeV1(candidate);
    if (!validated.ok) {
      return { ok: false, status: 400, errors: validated.errors };
    }

    const { recipe, fingerprint } = validated;
    const timestamp = this.nowIso();
    const serialized = JSON.stringify(recipe);

    type SaveTxResult =
      | { readonly kind: 'ok'; readonly record: StoredRecipeRecord }
      | { readonly kind: 'recipe_limit' }
      | { readonly kind: 'revision_limit' };

    const result = this.db.transaction<SaveTxResult>(() => {
      const existing = this.db.query<{ created_at: string }>(
        'SELECT created_at FROM recipes WHERE user_id = ? AND id = ? LIMIT 1',
        userId,
        recipe.id,
      )[0];

      const revStats = this.db.query<{
        total_rows: number;
        bad_rows: number;
        safe_max_rev: number | null;
      }>(
        `SELECT
           COUNT(*) AS total_rows,
           COALESCE(SUM(CASE
             WHEN typeof(revision_number) != 'integer'
               OR revision_number < 1
               OR revision_number >= ?
             THEN 1 ELSE 0
           END), 0) AS bad_rows,
           MAX(CASE
             WHEN typeof(revision_number) = 'integer'
               AND revision_number >= 1
               AND revision_number < ?
             THEN revision_number
           END) AS safe_max_rev
         FROM recipe_revisions
         WHERE user_id = ? AND recipe_id = ?`,
        MAX_REVISION_NUMBER,
        MAX_REVISION_NUMBER,
        userId,
        recipe.id,
      )[0];
      if ((revStats?.bad_rows ?? 0) > 0) {
        return { kind: 'revision_limit' };
      }
      const currentMaxRev = revStats?.safe_max_rev ?? 0;
      if (
        typeof currentMaxRev !== 'number'
        || !Number.isInteger(currentMaxRev)
        || currentMaxRev < 0
        || currentMaxRev >= MAX_REVISION_NUMBER
      ) {
        return { kind: 'revision_limit' };
      }

      const createdAt = existing?.created_at ?? timestamp;

      if (existing) {
        this.db.query(
          `UPDATE recipes
           SET name = ?, camera = ?, fingerprint = ?, recipe_json = ?, updated_at = ?
           WHERE user_id = ? AND id = ?`,
          recipe.name,
          recipe.camera,
          fingerprint,
          serialized,
          timestamp,
          userId,
          recipe.id,
        );
      } else {
        const [{ count }] = this.db.query<{ count: number }>(
          'SELECT COUNT(*) AS count FROM recipes WHERE user_id = ?',
          userId,
        );
        if (count >= MAX_RECIPES_PER_USER) return { kind: 'recipe_limit' };
        this.db.query(
          `INSERT INTO recipes (user_id, id, name, camera, fingerprint, recipe_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          userId,
          recipe.id,
          recipe.name,
          recipe.camera,
          fingerprint,
          serialized,
          createdAt,
          timestamp,
        );
      }

      const nextRev = currentMaxRev + 1;

      this.db.query(
        `INSERT INTO recipe_revisions (id, user_id, recipe_id, revision_number, fingerprint, note, recipe_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        userId,
        recipe.id,
        nextRev,
        fingerprint,
        note,
        serialized,
        timestamp,
      );

      this.db.query(
        `DELETE FROM recipe_revisions
         WHERE user_id = ? AND recipe_id = ?
           AND rowid NOT IN (
             SELECT rowid FROM recipe_revisions
             WHERE user_id = ? AND recipe_id = ?
             ORDER BY revision_number DESC, id DESC, rowid DESC
             LIMIT ?
           )`,
        userId,
        recipe.id,
        userId,
        recipe.id,
        MAX_REVISIONS_PER_RECIPE,
      );

      const saved = this.getRecipe(userId, recipe.id);
      if (!saved) {
        throw new Error('Saved recipe missing after insert');
      }
      return { kind: 'ok', record: saved };
    });

    if (result.kind === 'recipe_limit') {
      return { ok: false, status: 409, errors: [`Library limit of ${MAX_RECIPES_PER_USER} recipes reached. Delete a recipe to add another.`] };
    }
    if (result.kind === 'revision_limit') {
      return { ok: false, status: 409, errors: ['Recipe revision counter has reached its maximum limit.'] };
    }
    return { ok: true, record: result.record };
  }

  deleteRecipe(userId: string, recipeId: string): boolean {
    return this.db.transaction(() => {
      const existing = this.db.query<{ id: string }>(
        'SELECT id FROM recipes WHERE user_id = ? AND id = ? LIMIT 1',
        userId,
        recipeId,
      )[0];
      if (!existing) return false;
      this.db.query('DELETE FROM recipe_shares WHERE user_id = ? AND recipe_id = ?', userId, recipeId);
      this.db.query('DELETE FROM recipe_revisions WHERE user_id = ? AND recipe_id = ?', userId, recipeId);
      this.db.query('DELETE FROM recipes WHERE user_id = ? AND id = ?', userId, recipeId);
      return true;
    });
  }

  listRevisions(userId: string, recipeId: string): readonly RecipeRevisionRecord[] | null {
    const owned = this.getRecipe(userId, recipeId);
    if (!owned) return null;

    const rows = this.db.query<RevisionRow>(
      `SELECT id, recipe_id, revision_number, fingerprint, note, recipe_json, created_at
       FROM recipe_revisions
       WHERE user_id = ? AND recipe_id = ?
       ORDER BY revision_number DESC, id DESC, rowid DESC
       LIMIT ?`,
      userId,
      recipeId,
      MAX_REVISIONS_PER_RECIPE,
    );

    const revisions: RecipeRevisionRecord[] = [];
    for (const row of rows) {
      const revNum = safeRevisionNumber(row.revision_number);
      if (revNum === null) continue;
      const recipe = parseStoredRecipe(row.recipe_json, recipeId);
      if (!recipe) continue;
      revisions.push({
        id: row.id,
        recipeId: row.recipe_id,
        revisionNumber: revNum,
        fingerprint: fingerprintRecipe(recipe),
        note: row.note,
        recipe,
        createdAt: row.created_at,
      });
    }
    return revisions;
  }

  shareRecipe(userId: string, recipeId: string): { readonly token: string; readonly createdAt: string } | null {
    return this.db.transaction(() => {
      const owned = this.db.query<{ id: string }>(
        'SELECT id FROM recipes WHERE user_id = ? AND id = ? LIMIT 1',
        userId,
        recipeId,
      )[0];
      if (!owned) return null;

      const existing = this.db.query<{ token: string; created_at: string }>(
        'SELECT token, created_at FROM recipe_shares WHERE user_id = ? AND recipe_id = ? AND revoked_at IS NULL LIMIT 1',
        userId,
        recipeId,
      )[0];
      if (existing) {
        return { token: existing.token, createdAt: existing.created_at };
      }

      const token = randomShareToken();
      const createdAt = this.nowIso();
      this.db.query(
        'INSERT INTO recipe_shares (token, user_id, recipe_id, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
        token,
        userId,
        recipeId,
        createdAt,
      );
      return { token, createdAt };
    });
  }

  revokeShare(userId: string, recipeId: string): boolean {
    return this.db.transaction(() => {
      const existing = this.db.query<{ token: string }>(
        'SELECT token FROM recipe_shares WHERE user_id = ? AND recipe_id = ? AND revoked_at IS NULL LIMIT 1',
        userId,
        recipeId,
      )[0];
      if (!existing) return false;
      this.db.query(
        'UPDATE recipe_shares SET revoked_at = ? WHERE user_id = ? AND recipe_id = ? AND revoked_at IS NULL',
        this.nowIso(),
        userId,
        recipeId,
      );
      return true;
    });
  }

  getSharedRecipe(token: string): SharedRecipePayload | null {
    if (!/^[0-9a-f]{48}$/.test(token)) return null;
    const row = this.db.query<ShareLookupRow>(
      `SELECT s.token, r.id AS recipe_id, r.recipe_json, s.created_at
       FROM recipe_shares s
       JOIN recipes r ON r.user_id = s.user_id AND r.id = s.recipe_id
       WHERE s.token = ? AND s.revoked_at IS NULL
       LIMIT 1`,
      token,
    )[0];
    if (!row) return null;
    const recipe = parseStoredRecipe(row.recipe_json, row.recipe_id);
    if (!recipe) return null;
    return {
      token: row.token,
      recipe,
      fingerprint: fingerprintRecipe(recipe),
      sharedAt: row.created_at,
    };
  }

  listCollections(userId: string): readonly CollectionRecord[] {
    const rows = this.db.query<CollectionRow>(
      `SELECT id, name, description, recipe_ids_json, created_at, updated_at
       FROM collections
       WHERE user_id = ?
       ORDER BY updated_at DESC, id ASC`,
      userId,
    );
    return rows.map((row) => {
      let recipeIds: string[] = [];
      try {
        const parsedIds = z.array(z.string()).safeParse(JSON.parse(row.recipe_ids_json));
        if (parsedIds.success) recipeIds = parsedIds.data;
      } catch {
        recipeIds = [];
      }
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        recipeIds,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  saveCollection(userId: string, rawBody: unknown):
    | { readonly ok: true; readonly collection: CollectionRecord }
    | { readonly ok: false; readonly status: number; readonly errors: readonly string[] } {
    const parsed = CollectionInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'collection'}: ${i.message}`),
      };
    }

    const input = parsed.data;
    const id = input.id ?? crypto.randomUUID();
    const nowIso = this.nowIso();
    const idsJson = JSON.stringify(input.recipeIds);

    const collection = this.db.transaction(() => {
      const existing = this.db.query<{ created_at: string }>(
        'SELECT created_at FROM collections WHERE user_id = ? AND id = ? LIMIT 1',
        userId,
        id,
      )[0];
      const createdAt = existing?.created_at ?? nowIso;

      if (existing) {
        this.db.query(
          `UPDATE collections
           SET name = ?, description = ?, recipe_ids_json = ?, updated_at = ?
           WHERE user_id = ? AND id = ?`,
          input.name,
          input.description,
          idsJson,
          nowIso,
          userId,
          id,
        );
      } else {
        const [{ count }] = this.db.query<{ count: number }>(
          'SELECT COUNT(*) AS count FROM collections WHERE user_id = ?',
          userId,
        );
        if (count >= MAX_COLLECTIONS_PER_USER) return null;
        this.db.query(
          `INSERT INTO collections (user_id, id, name, description, recipe_ids_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          userId,
          id,
          input.name,
          input.description,
          idsJson,
          createdAt,
          nowIso,
        );
      }

      return {
        id,
        name: input.name,
        description: input.description,
        recipeIds: input.recipeIds,
        createdAt,
        updatedAt: nowIso,
      };
    });

    if (!collection) {
      return {
        ok: false,
        status: 409,
        errors: [`Collection limit of ${MAX_COLLECTIONS_PER_USER} reached. Update an existing collection instead.`],
      };
    }
    return { ok: true, collection };
  }
}
