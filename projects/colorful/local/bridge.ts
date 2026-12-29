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

const LOCAL_STORAGE_KEY = 'colorful.local.recipes.v1';

function readLocalCache(): StoredRecipe[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: StoredRecipe[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Partial<StoredRecipe>;
      const recipeCheck = RecipeV1Schema.safeParse(record.recipe);
      if (!recipeCheck.success) continue;
      results.push({
        id: recipeCheck.data.id,
        recipe: recipeCheck.data,
        fingerprint: fingerprintRecipe(recipeCheck.data),
        source: 'local',
        revisionCount: typeof record.revisionCount === 'number' ? record.revisionCount : 1,
        shareToken: null,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString(),
      });
    }
    return results;
  } catch {
    return [];
  }
}

function writeLocalCache(recipes: readonly StoredRecipe[]): void {
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(recipes));
  } catch {
    // ignore storage quota errors
  }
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

  async listRecipes(): Promise<readonly StoredRecipe[]> {
    try {
      const response = await fetch('/api/local/recipes', { headers: { Accept: 'application/json' } });
      if (response.ok) {
        const data = (await response.json()) as { recipes?: StoredRecipe[] };
        if (Array.isArray(data.recipes)) {
          return data.recipes;
        }
      }
    } catch {
      // fall back to local browser cache + starters
    }
    const localSaved = readLocalCache();
    const localIds = new Set(localSaved.map((item) => item.id));
    return [...localSaved, ...starterRecords().filter((item) => !localIds.has(item.id))];
  },

  async saveRecipe(recipe: RecipeV1, note = ''): Promise<StoredRecipe> {
    try {
      const response = await fetch('/api/local/recipes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipe, note }),
      });
      if (response.ok) {
        const data = (await response.json()) as { recipe: StoredRecipe };
        return data.recipe;
      }
    } catch {
      // persist in local browser storage when daemon is offline
    }

    const now = new Date().toISOString();
    const existing = readLocalCache();
    const prev = existing.find((item) => item.id === recipe.id);
    const saved: StoredRecipe = {
      id: recipe.id,
      recipe,
      fingerprint: fingerprintRecipe(recipe),
      source: 'local',
      revisionCount: (prev?.revisionCount ?? 0) + 1,
      shareToken: null,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    const next = [saved, ...existing.filter((item) => item.id !== recipe.id)];
    writeLocalCache(next);
    return saved;
  },

  async deleteRecipe(id: string): Promise<void> {
    try {
      const response = await fetch(`/api/local/recipes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (response.ok) return;
    } catch {
      // fall through to local cache
    }
    const next = readLocalCache().filter((item) => item.id !== id);
    writeLocalCache(next);
  },

  async shareRecipe(): Promise<ShareLinkInfo> {
    throw new Error('Sharing links requires the hosted Cozy Commons build. Export RecipeV1 JSON or RECIPES.TXT locally.');
  },

  async revokeShare(): Promise<void> {
    // no-op in local mode
  },

  async listRevisions(): Promise<readonly RecipeRevision[]> {
    return [];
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
