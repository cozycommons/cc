import type { AppUser } from './index.ts';
import {
  IMMUTABLE_BLOB_CACHE,
  blobUrl,
  isSha256,
  isValidChannel,
  parseChannelPointer,
  parseReleaseManifest,
  type ChannelPointer,
  type ReleaseManifest,
} from './release.ts';

export { blobUrl };

export interface BlobEnv {
  BLOBS?: R2Bucket;
}

const BLOB_PATH_RE = /^\/api\/blobs\/(app|me)\/([^/]+)$/;
const RELEASE_PATH_RE = /^\/api\/release\/([^/]+)$/;
const POINTER_TTL_MS = 30_000;

interface CachedPointer {
  pointer: ChannelPointer;
  manifest: ReleaseManifest;
  expiresAt: number;
}

const channelCache = new Map<string, CachedPointer>();

export function clearReleaseCache(): void {
  channelCache.clear();
}

function noStoreJson(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

interface ParsedRange {
  offset: number;
  length: number;
  start: number;
  end: number;
}

function parseByteRange(header: string, size: number): ParsedRange | 'ignore' | 'unsatisfiable' {
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return 'ignore';
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return 'ignore';
  const dash = spec.indexOf('-');
  if (dash === -1) return 'ignore';
  const left = spec.slice(0, dash).trim();
  const right = spec.slice(dash + 1).trim();
  if (left === '' && right === '') return 'ignore';
  if (size <= 0) return 'unsatisfiable';

  const bigSize = BigInt(size);
  if (left === '') {
    if (!/^\d+$/.test(right)) return 'ignore';
    const suffix = BigInt(right);
    if (suffix <= 0n) return 'unsatisfiable';
    const length = Number(suffix >= bigSize ? bigSize : suffix);
    const start = size - length;
    return { offset: start, length, start, end: size - 1 };
  }

  if (!/^\d+$/.test(left)) return 'ignore';
  const bigStart = BigInt(left);
  if (bigStart >= bigSize) return 'unsatisfiable';
  const start = Number(bigStart);

  if (right === '') {
    return { offset: start, length: size - start, start, end: size - 1 };
  }
  if (!/^\d+$/.test(right)) return 'ignore';
  const bigEnd = BigInt(right);
  if (bigEnd < bigStart) return 'ignore';
  const end = Number(bigEnd >= bigSize ? bigSize - 1n : bigEnd);
  return { offset: start, length: end - start + 1, start, end };
}

async function handleBlobRequest(
  bucket: R2Bucket,
  request: Request,
  scope: 'app' | 'me',
  digest: string,
  user: AppUser,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'private, no-store' },
    });
  }
  if (!isSha256(digest)) {
    return noStoreJson({ detail: 'Not found' }, 404);
  }

  // Scope key is always derived from the edge-verified user identity, never from the URL.
  const key = scope === 'app' ? `app/${digest}` : `user/${user.id}/${digest}`;
  const head = await bucket.head(key);
  if (!head) return noStoreJson({ detail: 'Not found' }, 404);

  const contentType = head.httpMetadata?.contentType || 'application/octet-stream';
  const baseHeaders: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': IMMUTABLE_BLOB_CACHE,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Type': contentType,
    ETag: `"${digest}"`,
    'X-Content-Type-Options': 'nosniff',
  };

  if (request.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Length': String(head.size) },
    });
  }

  const rangeHeader = request.headers.get('Range');
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, head.size);
    if (parsed === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${head.size}`,
          'Cache-Control': 'private, no-store',
        },
      });
    }
    if (parsed !== 'ignore') {
      const obj = await bucket.get(key, {
        range: { offset: parsed.offset, length: parsed.length },
      });
      if (!obj) return noStoreJson({ detail: 'Not found' }, 404);
      return new Response(obj.body, {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Length': String(parsed.length),
          'Content-Range': `bytes ${parsed.start}-${parsed.end}/${head.size}`,
        },
      });
    }
  }

  const obj = await bucket.get(key);
  if (!obj) return noStoreJson({ detail: 'Not found' }, 404);
  return new Response(obj.body, {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(obj.size) },
  });
}

async function handleReleaseRequest(
  bucket: R2Bucket,
  request: Request,
  channel: string,
  now: () => number,
): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET', 'Cache-Control': 'private, no-store' },
    });
  }
  if (!isValidChannel(channel)) {
    return noStoreJson({ detail: 'Not found' }, 404);
  }

  const fresh = new URL(request.url).searchParams.get('fresh') === '1';
  const cached = !fresh ? channelCache.get(channel) : undefined;
  if (cached && cached.expiresAt > now()) {
    return noStoreJson({
      release: cached.pointer.release,
      channel,
      manifest: cached.manifest,
      history: cached.pointer.history,
    });
  }

  const pointerObj = await bucket.get(`channels/${channel}.json`);
  if (!pointerObj) return noStoreJson({ detail: 'No active release' }, 404);

  let pointer: ChannelPointer;
  try {
    pointer = parseChannelPointer(await pointerObj.json());
  } catch {
    return noStoreJson({ detail: 'Corrupt channel pointer' }, 500);
  }

  const manifestObj = await bucket.get(`releases/${pointer.release}.json`);
  if (!manifestObj) return noStoreJson({ detail: 'Release manifest missing' }, 404);

  let manifest: ReleaseManifest;
  try {
    manifest = parseReleaseManifest(await manifestObj.json());
  } catch {
    return noStoreJson({ detail: 'Corrupt release manifest' }, 500);
  }

  channelCache.set(channel, { pointer, manifest, expiresAt: now() + POINTER_TTL_MS });
  return noStoreJson({
    release: pointer.release,
    channel,
    manifest,
    history: pointer.history,
  });
}

export function blobRoutes(
  env: BlobEnv,
  request: Request,
  user: AppUser | null,
  now: () => number = Date.now,
): Promise<Response> | null {
  const pathname = new URL(request.url).pathname;
  const isBlobPath = pathname.startsWith('/api/blobs/');
  const isReleasePath = pathname.startsWith('/api/release/');
  if (!isBlobPath && !isReleasePath) return null;

  if (!user) return Promise.resolve(noStoreJson({ detail: 'Authentication required' }, 401));
  if (!env.BLOBS) return Promise.resolve(noStoreJson({ detail: 'Not found' }, 404));

  if (isBlobPath) {
    const match = pathname.match(BLOB_PATH_RE);
    if (!match) return Promise.resolve(noStoreJson({ detail: 'Not found' }, 404));
    return handleBlobRequest(env.BLOBS, request, match[1] as 'app' | 'me', match[2], user);
  }

  const relMatch = pathname.match(RELEASE_PATH_RE);
  if (!relMatch) return Promise.resolve(noStoreJson({ detail: 'Not found' }, 404));
  return handleReleaseRequest(env.BLOBS, request, relMatch[1], now);
}
