import { validateRecipeV1, type RecipeV1 } from '../../src/core/recipeV1.ts';
import type {
  ColorfulBridge,
  RecipeRevision,
  SessionInfo,
  ShareLinkInfo,
  StoredRecipe,
} from './bridgeTypes.ts';
import {
  sanitizeRecipeRevisions,
  sanitizeStoredRecipe,
  sanitizeStoredRecipes,
} from './revisionValidation.ts';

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
    const data = await fetchJson<{ recipes?: unknown }>('/api/colorful/recipes');
    if (!Array.isArray(data.recipes)) throw new Error('Invalid library response.');
    return sanitizeStoredRecipes(data.recipes);
  },

  async saveRecipe(recipe: RecipeV1, note = ''): Promise<StoredRecipe> {
    const data = await fetchJson<{ recipe?: unknown }>('/api/colorful/recipes', {
      method: 'POST',
      body: JSON.stringify({ recipe, note }),
    });
    const sanitized = sanitizeStoredRecipe(data.recipe);
    if (!sanitized) throw new Error('Server returned an invalid recipe payload.');
    return sanitized;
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
    const data = await fetchJson<{ revisions?: unknown }>(
      `/api/colorful/recipes/${encodeURIComponent(id)}/revisions`,
      { method: 'GET' },
    );
    if (!Array.isArray(data.revisions)) throw new Error('Invalid revisions response.');
    return sanitizeRecipeRevisions(data.revisions, id).revisions;
  },

  async loadSharedRecipe(token: string) {
    const response = await fetch(`/api/colorful/shared/${encodeURIComponent(token)}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`Could not load shared recipe (${response.status}).`);
    }
    const data = (await response.json()) as { shared?: { recipe?: unknown } };
    const checked = validateRecipeV1(data.shared?.recipe);
    if (!checked.ok) {
      throw new Error('Shared recipe payload failed validation.');
    }
    return {
      recipe: checked.recipe,
      fingerprint: checked.fingerprint,
    };
  },
};
