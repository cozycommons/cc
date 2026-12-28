import { publicRoutes, singleton } from '@cozy/app/http';
import { profile, rank } from '../taste.js';
import { isClip, launch, type Film } from './films.ts';
import { generate } from './generate.ts';
import { networkOf, verifiedUser, viewerOf, type Viewer } from './identity.ts';
import { LoopDO, type Env, type MediaKind, type Reaction } from './loop-do.ts';

export { LoopDO };

const BODY_BYTES = 2048;
const MAX_WATCHED_MS = 72_000;
const mediaTypes: Record<MediaKind, string> = { image: 'image/jpeg', voice: 'audio/mpeg' };

function json(data: unknown, status = 200, cacheControl = 'private, no-store') {
  return Response.json(data, { status, headers: { 'Cache-Control': cacheControl } });
}

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') return json({ error: 'Send JSON' }, 415);
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > BODY_BYTES) return json({ error: 'Too large' }, 413);
    text += decoder.decode(chunk, { stream: true });
  }
  try {
    const body: unknown = JSON.parse(text + decoder.decode());
    if (typeof body === 'object' && body !== null) return { ...body };
  } catch { /* answered below */ }
  return json({ error: 'Invalid JSON' }, 400);
}

async function media(env: Env, clip: string, kind: MediaKind) {
  if (!isClip(clip)) return json({ error: 'Unknown film' }, 400);
  const bytes = await singleton(env.LOOP).media(clip, kind);
  if (!bytes) return json({ error: 'Not found' }, 404);
  return new Response(bytes, {
    headers: {
      'Content-Type': mediaTypes[kind],
      'Cache-Control': 'private, max-age=86400, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function feed(env: Env, viewer: Viewer, clip: string | null) {
  const share = isClip(clip) ? clip : null;
  const { films, views, totals } = await singleton(env.LOOP).library(viewer.key, share);
  const signals = new Map(views.map((view) => [view.clip, view]));
  const counts = new Map(totals.map((total) => [total.clip, total]));
  const withState = (film: Film, id: string, personal: boolean) => {
    const mine = signals.get(id), all = counts.get(id);
    return {
      ...film, id, personal, liked: mine?.liked === 1, saved: mine?.saved === 1, watched: mine?.watched ?? null,
      likes: all?.likes ?? 0, saves: all?.saves ?? 0,
    };
  };
  const available = new Map([
    ...films.map(({ id, film }) => withState(JSON.parse(film), id, true)),
    ...[...launch].map(([id, film]) => withState(film, id, false)),
  ].map((film) => [film.id, film]));
  const reacted = views.flatMap(({ clip: id }) => available.get(id) ?? []);
  const unseen = [...available.values()].filter((film) => film.watched === null);
  const history = reacted.slice(0, 80).map((film) => ({ film, watched: film.watched, liked: film.liked, saved: film.saved }));
  return json({
    feed: history.length ? rank(unseen, profile(history)) : unseen,
    previous: reacted.filter((film) => film.watched !== null),
    shared: share ? available.get(share) : undefined,
    account: viewer.account,
    generation: Boolean(process.env.OPENAI_API_KEY?.trim()),
  });
}

function reaction({ id, kind, value }: Record<string, unknown>): Reaction | null {
  if (!isClip(id)) return null;
  if (kind === 'watch') {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_WATCHED_MS ? { id, kind, value } : null;
  }
  return (kind === 'liked' || kind === 'saved') && typeof value === 'boolean' ? { id, kind, value } : null;
}

async function post(request: Request, env: Env, viewer: Viewer) {
  // A page left open while another tab signed in or out must not act for the new account.
  const expected = request.headers.get('X-Loop-Account');
  if (expected !== null && expected !== (viewer.account ?? 'anonymous')) return json({ error: 'Your account changed' }, 409);
  const body = await readJson(request);
  if (body instanceof Response) return body;
  if (body.kind === 'generate') {
    const note = body.note === undefined ? null : typeof body.note === 'string' ? body.note.trim() : '';
    if (note === '' || (note && note.length > 240)) return json({ error: 'Invalid note' }, 400);
    // The launch library keeps playing without a key, so this is an ordinary answer.
    if (!process.env.OPENAI_API_KEY?.trim()) return json({ films: [], unavailable: true });
    return json(await generate(env, viewer.key, note, networkOf(request.headers)));
  }
  const react = reaction(body);
  if (!react) return json({ error: 'Invalid reaction' }, 400);
  switch (await singleton(env.LOOP).react(viewer.key, networkOf(request.headers), react)) {
    case 'saved': return json({ ok: true });
    case 'missing': return json({ error: 'Not found' }, 404);
    case 'limited': return json({ error: 'Too many reactions' }, 429);
  }
}

async function answer(viewer: Viewer, respond: () => Promise<Response>) {
  let response: Response;
  try {
    response = await respond();
  } catch (error) {
    console.error('Feed request failed', error instanceof Error ? error.message : 'unknown');
    response = json({ error: 'Try again shortly' }, 503);
  }
  if (viewer.setCookie) response.headers.append('Set-Cookie', viewer.setCookie);
  return response;
}

export default publicRoutes<Env>({
  '/health': { GET: () => json({ ok: true, app: 'loop' }, 200, 'no-store') },
  '/api/loop/health': {
    GET: (request) => {
      const user = verifiedUser(request.headers);
      return json({ status: 'ok', user_id: user?.id ?? null, role: user?.role ?? 'public' }, 200, 'no-store');
    },
  },
  '/api/feed': {
    GET: (request, env) => {
      const query = new URL(request.url).searchParams;
      for (const kind of ['image', 'voice'] as const) {
        const clip = query.get(kind);
        // Media needs no viewer: a film's random ID is what a share link gives away.
        if (clip) return answer({ key: '', account: null }, () => media(env, clip, kind));
      }
      const viewer = viewerOf(request.headers);
      return answer(viewer, () => feed(env, viewer, query.get('clip')));
    },
    POST: (request, env) => {
      const viewer = viewerOf(request.headers);
      return answer(viewer, () => post(request, env, viewer));
    },
  },
}, { rejectUnknownApi: true });
