import { STARTER_RECIPES, fingerprintRecipe, type RecipeV1 } from '../../src/core/recipeV1.ts';
import type {
  ColorfulBridge,
  RecipeRevision,
  SessionInfo,
  ShareLinkInfo,
  StoredRecipe,
} from './bridgeTypes.ts';

function fallbackStarters(): readonly StoredRecipe[] {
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

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers,
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const payload = (await response.json()) as { detail?: string; errors?: string[] };
      if (payload.errors?.length) message = payload.errors.join('; ');
      else if (payload.detail) message = payload.detail;
    } catch {
      // keep status message
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export const colorfulBridge: ColorfulBridge = {
  mode: 'hosted',
  localCapabilities: null,

  async getSession(): Promise<SessionInfo> {
    try {
      const data = await fetchJson<{
        user_id?: string | null;
        role?: 'owner' | 'contributor' | 'member' | 'public';
      }>('/api/colorful/health', { method: 'GET' });
      const userId = typeof data.user_id === 'string' && data.user_id.length > 0 ? data.user_id : null;
      return {
        mode: 'hosted',
        signedIn: userId !== null,
        userId,
        role: data.role ?? 'public',
      };
    } catch {
      return {
        mode: 'hosted',
        signedIn: false,
        userId: null,
        role: 'public',
      };
    }
  },

  async listRecipes(): Promise<readonly StoredRecipe[]> {
    try {
      const data = await fetchJson<{ recipes: StoredRecipe[] }>('/api/colorful/recipes', { method: 'GET' });
      return data.recipes;
    } catch {
      return fallbackStarters();
    }
  },

  async saveRecipe(recipe: RecipeV1, note = ''): Promise<StoredRecipe> {
    const data = await fetchJson<{ recipe: StoredRecipe }>('/api/colorful/recipes', {
      method: 'POST',
      body: JSON.stringify({ recipe, note }),
    });
    return data.recipe;
  },

  async deleteRecipe(id: string): Promise<void> {
    await fetchJson<{ deleted: boolean }>(`/api/colorful/recipes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async shareRecipe(id: string): Promise<ShareLinkInfo> {
    return fetchJson<ShareLinkInfo>(`/api/colorful/recipes/${encodeURIComponent(id)}/share`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async revokeShare(id: string): Promise<void> {
    await fetchJson<{ revoked: boolean }>(`/api/colorful/recipes/${encodeURIComponent(id)}/share`, {
      method: 'DELETE',
    });
  },

  async listRevisions(id: string): Promise<readonly RecipeRevision[]> {
    const data = await fetchJson<{ revisions: RecipeRevision[] }>(
      `/api/colorful/recipes/${encodeURIComponent(id)}/revisions`,
      { method: 'GET' },
    );
    return data.revisions;
  },

  async loadSharedRecipe(token: string) {
    try {
      const data = await fetchJson<{ shared: { recipe: RecipeV1; fingerprint: string } }>(
        `/api/colorful/shared/${encodeURIComponent(token)}`,
        { method: 'GET' },
      );
      return {
        recipe: data.shared.recipe,
        fingerprint: fingerprintRecipe(data.shared.recipe),
      };
    } catch {
      return null;
    }
  },
};
