import { userId as parseUserId } from '@cozy/app/http';
import { ColorfulService, starterRecipeRecords } from './storage.ts';

type CommonsRole = 'owner' | 'contributor' | 'member' | 'public';

interface RequestIdentity {
  readonly userId: string | null;
  readonly role: CommonsRole;
}

function parseIdentity(headers: Headers): RequestIdentity {
  const rawRole = headers.get('X-Commons-App-Role');
  const parsedId = parseUserId(headers.get('X-Commons-App-User'));
  if (parsedId && (rawRole === 'owner' || rawRole === 'contributor' || rawRole === 'member')) {
    return { userId: parsedId, role: rawRole };
  }
  return { userId: null, role: 'public' };
}

function jsonResponse(data: unknown, status = 200, isPrivate = true): Response {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': isPrivate ? 'private, no-store' : 'no-store',
    },
  });
}

const MAX_BODY_BYTES = 256 * 1024;

async function parseJsonBody(request: Request): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const tooLarge = () => ({ ok: false, response: jsonResponse({ detail: 'Payload too large' }, 413) } as const);
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return { ok: false, response: jsonResponse({ detail: 'Invalid JSON body' }, 400) };
  try {
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    return { ok: true, data: JSON.parse(text + decoder.decode()) };
  } catch {
    return { ok: false, response: jsonResponse({ detail: 'Invalid JSON body' }, 400) };
  } finally {
    reader.releaseLock();
  }
}

export function createColorfulRouter(service: ColorfulService) {
  return async function handleColorfulRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const identity = parseIdentity(request.headers);

    if (path === '/api/colorful/health' && method === 'GET') {
      return jsonResponse({
        status: 'ok',
        mode: 'hosted',
        user_id: identity.userId,
        role: identity.role,
      }, 200, identity.userId !== null);
    }

    const shareMatch = /^\/api\/colorful\/shared\/([0-9a-f]{48})$/.exec(path);
    if (shareMatch && method === 'GET') {
      const shared = service.getSharedRecipe(shareMatch[1]);
      if (!shared) {
        return jsonResponse({ detail: 'Shared recipe not found' }, 404, false);
      }
      return jsonResponse({ shared }, 200, false);
    }

    if (path === '/api/colorful/recipes' && method === 'GET') {
      const starters = starterRecipeRecords();
      if (!identity.userId) {
        return jsonResponse({ recipes: starters, signedIn: false }, 200, false);
      }
      const owned = service.listRecipes(identity.userId);
      const ownedIds = new Set(owned.map((item) => item.id));
      const merged = [...owned, ...starters.filter((s) => !ownedIds.has(s.id))];
      return jsonResponse({ recipes: merged, signedIn: true }, 200, true);
    }

    if (!identity.userId) {
      return jsonResponse({ detail: 'Sign in required' }, 401, true);
    }

    if (path === '/api/colorful/recipes' && method === 'POST') {
      const body = await parseJsonBody(request);
      if (!body.ok) return body.response;
      const saved = service.saveRecipe(identity.userId, body.data);
      if (!saved.ok) {
        return jsonResponse({ detail: 'Validation failed', errors: saved.errors }, saved.status, true);
      }
      return jsonResponse({ recipe: saved.record }, 200, true);
    }

    const recipeMatch = /^\/api\/colorful\/recipes\/([^/]+)(?:\/(revisions|share))?$/.exec(path);
    if (recipeMatch) {
      const resource = recipeMatch[2];
      let recipeId: string;
      try {
        recipeId = decodeURIComponent(recipeMatch[1]);
      } catch {
        return jsonResponse({ detail: 'Invalid recipe ID encoding' }, 400);
      }

      if (resource === 'revisions' && method === 'GET') {
        const revisions = service.listRevisions(identity.userId, recipeId);
        if (!revisions) {
          return jsonResponse({ detail: 'Recipe not found' }, 404, true);
        }
        return jsonResponse({ revisions }, 200, true);
      }

      if (resource === 'share') {
        if (method === 'POST') {
          const share = service.shareRecipe(identity.userId, recipeId);
          if (!share) {
            return jsonResponse({ detail: 'Recipe not found' }, 404, true);
          }
          return jsonResponse({
            token: share.token,
            createdAt: share.createdAt,
            shareUrl: `${url.origin}/?shared=${share.token}`,
          }, 200, true);
        }
        if (method === 'DELETE') {
          const revoked = service.revokeShare(identity.userId, recipeId);
          if (!revoked) {
            return jsonResponse({ detail: 'No active share for recipe' }, 404, true);
          }
          return jsonResponse({ revoked: true }, 200, true);
        }
        return jsonResponse({ detail: 'Method not allowed' }, 405, true);
      }

      if (!resource) {
        if (method === 'GET') {
          const found = service.getRecipe(identity.userId, recipeId);
          if (!found) {
            return jsonResponse({ detail: 'Recipe not found' }, 404, true);
          }
          return jsonResponse({ recipe: found }, 200, true);
        }
        if (method === 'DELETE') {
          const deleted = service.deleteRecipe(identity.userId, recipeId);
          if (!deleted) {
            return jsonResponse({ detail: 'Recipe not found' }, 404, true);
          }
          return jsonResponse({ deleted: true }, 200, true);
        }
        return jsonResponse({ detail: 'Method not allowed' }, 405, true);
      }
    }

    if (path === '/api/colorful/collections') {
      if (method === 'GET') {
        return jsonResponse({ collections: service.listCollections(identity.userId) }, 200, true);
      }
      if (method === 'POST') {
        const body = await parseJsonBody(request);
        if (!body.ok) return body.response;
        const saved = service.saveCollection(identity.userId, body.data);
        if (!saved.ok) {
          return jsonResponse({ detail: 'Validation failed', errors: saved.errors }, saved.status, true);
        }
        return jsonResponse({ collection: saved.collection }, 200, true);
      }
      return jsonResponse({ detail: 'Method not allowed' }, 405, true);
    }

    return jsonResponse({ detail: 'Not found' }, 404, true);
  };
}

export interface WorkerRouteDeps {
  readonly fetchAssets: (request: Request) => Promise<Response>;
  readonly fetchDo: (request: Request) => Promise<Response>;
}

const noStore = { 'Cache-Control': 'no-store' };

export async function routeWorkerRequest(request: Request, deps: WorkerRouteDeps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/health' && request.method === 'GET') {
    return Response.json({ ok: true, app: 'colorful' }, { headers: noStore });
  }

  if (path.startsWith('/_admin/')) {
    return Response.json({ detail: 'Not found' }, { status: 404, headers: noStore });
  }

  if (path.startsWith('/api/colorful/')) {
    return deps.fetchDo(request);
  }

  if (path.startsWith('/api/')) {
    return Response.json({ detail: 'Not found' }, { status: 404, headers: noStore });
  }

  return deps.fetchAssets(request);
}
