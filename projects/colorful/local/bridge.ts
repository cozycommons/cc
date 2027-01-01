import { z } from 'zod';
import { STARTER_RECIPES, RecipeV1Schema, fingerprintRecipe, type RecipeV1 } from '../src/core/recipeV1.ts';
import type {
  ColorfulBridge,
  LocalCameraStatus,
  LocalCullSummary,
  RecipeRevision,
  SessionInfo,
  ShareLinkInfo,
  StoredRecipe,
} from '../frontend/src/bridgeTypes.ts';
import {
  sanitizeRecipeRevisions,
  sanitizeStoredRecipe,
  sanitizeStoredRecipes,
} from '../frontend/src/revisionValidation.ts';

const LOCAL_STORAGE_KEY = 'colorful.local.recipes.v1';

const CachedRecipe = z.object({
  recipe: RecipeV1Schema,
  revisionCount: z.number().int().positive().default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  history: z.array(z.object({
    recipe: RecipeV1Schema,
    revisionNumber: z.number().int().positive(),
    note: z.string(),
    createdAt: z.string(),
  })).default([]),
});

function readLocalCache() {
  const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
  const parsed = CachedRecipe.array().parse(JSON.parse(raw ?? '[]'));
  return parsed.map(item => ({
    ...item,
    id: item.recipe.id,
    fingerprint: fingerprintRecipe(item.recipe),
    source: 'local' as const,
    shareToken: null,
  }));
}

function writeLocalCache(recipes: readonly z.infer<typeof CachedRecipe>[]): void {
  window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(recipes));
}

async function localApi(path: string, init?: RequestInit) {
  const response = await fetch('/api/local/recipes' + path, init).catch(() => null);
  if (!response || response.status === 404 || response.status === 405) return null;
  if (!response.ok) throw new Error(`Local library request failed (HTTP ${response.status}).`);
  if (response.headers.get('content-type')?.includes('text/html')) return null;
  return response;
}

function starterRecords(): StoredRecipe[] {
  const now = '2026-01-01T00:00:00.000Z';
  return STARTER_RECIPES.map((recipe) => ({
    id: recipe.id,
    recipe,
    fingerprint: fingerprintRecipe(recipe),
    source: 'starter',
    revisionCount: 1,
    shareToken: null,
    createdAt: now,
    updatedAt: now,
  }));
}

export const colorfulBridge: ColorfulBridge = {
  mode: 'local',
  localCapabilities: {
    cull: true,
    camera: true,
    cullBaseUrl: '/api/cull',
    cameraBaseUrl: '/api/camera',
  },

  async getSession(): Promise<SessionInfo> {
    return {
      mode: 'local',
      signedIn: true,
      userId: 'local-loopback',
      role: 'local',
    };
  },

  async listRecipes(onWarning): Promise<readonly StoredRecipe[]> {
    const response = await localApi('');
    if (response) {
      const data = (await response.json()) as { recipes?: unknown };
      if (!Array.isArray(data.recipes)) throw new Error('Invalid local library response.');
      const validRecipes = sanitizeStoredRecipes(data.recipes);
      const localIds = new Set(validRecipes.map((item) => item.id));
      return [...validRecipes, ...starterRecords().filter((item) => !localIds.has(item.id))];
    }
    onWarning?.('Local server unavailable. Showing recipes stored in this browser.');
    const localSaved = readLocalCache();
    const localIds = new Set(localSaved.map((item) => item.id));
    return [...localSaved, ...starterRecords().filter((item) => !localIds.has(item.id))];
  },

  async saveRecipe(recipe: RecipeV1, note = ''): Promise<StoredRecipe> {
    const response = await localApi('', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipe, note }),
    });
    if (response) {
      const data = (await response.json()) as { recipe?: unknown };
      const sanitized = sanitizeStoredRecipe(data.recipe);
      if (!sanitized) throw new Error('Local server returned an invalid recipe payload.');
      return sanitized;
    }
    const now = new Date().toISOString();
    const existing = readLocalCache();
    const prev = existing.find((item) => item.id === recipe.id);
    const revisionCount = (prev?.revisionCount ?? 0) + 1;
    const history = prev && !prev.history.length
      ? [{ recipe: prev.recipe, revisionNumber: prev.revisionCount, note: '', createdAt: prev.updatedAt }]
      : prev?.history ?? [];
    const saved = {
      id: recipe.id,
      recipe,
      fingerprint: fingerprintRecipe(recipe),
      source: 'local' as const,
      revisionCount,
      history: [{ recipe, revisionNumber: revisionCount, note, createdAt: now }, ...history],
      shareToken: null,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    writeLocalCache([saved, ...existing.filter((item) => item.id !== recipe.id)]);
    return saved;
  },

  async deleteRecipe(id: string): Promise<void> {
    if (await localApi('/' + encodeURIComponent(id), { method: 'DELETE' })) return;
    writeLocalCache(readLocalCache().filter((item) => item.id !== id));
  },

  async shareRecipe(): Promise<ShareLinkInfo> {
    throw new Error('Sharing links requires the hosted Cozy Commons build. Export RecipeV1 JSON or RECIPES.TXT locally.');
  },

  async revokeShare(id): Promise<void> {
    const response = await localApi(`/${encodeURIComponent(id)}/share`, { method: 'DELETE' });
    if (!response) throw new Error('The local server could not revoke this share.');
  },

  async listRevisions(id): Promise<readonly RecipeRevision[]> {
    const response = await localApi(`/${encodeURIComponent(id)}/revisions`);
    if (response) {
      const data = (await response.json()) as { revisions?: unknown };
      if (!Array.isArray(data.revisions)) throw new Error('Invalid local revisions response.');
      return sanitizeRecipeRevisions(data.revisions, id).revisions;
    }
    const saved = readLocalCache().find(item => item.id === id);
    if (!saved) throw new Error('Revision history unavailable on the local server.');
    const history = saved.history.length ? saved.history : [
      { recipe: saved.recipe, revisionNumber: saved.revisionCount, note: '', createdAt: saved.updatedAt },
    ];
    return sanitizeRecipeRevisions(
      history.map(item => ({
        ...item,
        id: `${id}-${item.revisionNumber}`,
        recipeId: id,
        fingerprint: fingerprintRecipe(item.recipe),
      })),
      id,
    ).revisions;
  },

  async loadSharedRecipe() {
    return null;
  },

  async listCullSessions(): Promise<LocalCullSummary> {
    const endpoint = '/api/cull/sessions';
    try {
      const response = await fetch(endpoint, { headers: { Accept: 'application/json' } });
      if (response.ok) {
        const data = (await response.json()) as {
          sessions?: { id: string; label: string; photoCount: number; picksCount: number; updatedAt: string }[];
        };
        return {
          connected: true,
          endpoint,
          sessions: Array.isArray(data.sessions) ? data.sessions : [],
        };
      }
      return {
        connected: false,
        endpoint,
        sessions: [],
        detail: `Local cull bridge returned HTTP ${response.status}.`,
      };
    } catch {
      return {
        connected: false,
        endpoint,
        sessions: [],
        detail: 'Start the loopback cull server on 127.0.0.1 to inspect local contact sheets and apply live recipe LUTs.',
      };
    }
  },

  async getCameraStatus(): Promise<LocalCameraStatus> {
    const endpoint = '/api/camera/status';
    try {
      const response = await fetch(endpoint, { headers: { Accept: 'application/json' } });
      if (response.ok) {
        const data = (await response.json()) as {
          connected?: boolean;
          targetLabel?: string;
          mountPath?: string | null;
          detail?: string;
        };
        return {
          connected: Boolean(data.connected),
          endpoint,
          targetLabel: data.targetLabel ?? 'Local Camera Bridge',
          mountPath: data.mountPath ?? null,
          detail: data.detail,
        };
      }
      return {
        connected: false,
        endpoint,
        targetLabel: 'Local Camera Bridge',
        mountPath: null,
        detail: `Camera bridge returned HTTP ${response.status}.`,
      };
    } catch {
      return {
        connected: false,
        endpoint,
        targetLabel: 'Local Camera Bridge',
        mountPath: null,
        detail: 'Mount this bundle behind the local colorful CLI loopback server to sync RECIPES.TXT directly to camera storage.',
      };
    }
  },

  async pushRecipeToCamera(recipe: RecipeV1, grkitText: string) {
    try {
      const response = await fetch('/api/camera/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipe,
          fingerprint: fingerprintRecipe(recipe),
          grkitText,
        }),
      });
      if (response.ok) {
        return { ok: true, message: `Pushed "${recipe.name}" to local camera bridge.` };
      }
      return { ok: false, message: `Camera bridge returned HTTP ${response.status}.` };
    } catch {
      return {
        ok: false,
        message: 'Local camera bridge is not reachable on this origin. Download RECIPES.TXT from Export instead.',
      };
    }
  },
};
