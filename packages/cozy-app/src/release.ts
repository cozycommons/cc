export const RELEASE_FORMAT = 'cozy-release/1' as const;
export const CHANNEL_FORMAT = 'cozy-channel/1' as const;
export const IMMUTABLE_BLOB_CACHE = 'private, max-age=31536000, immutable' as const;
export const MAX_CHANNEL_HISTORY = 20;

const SHA256_RE = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type BlobTier = 'r2' | 'vault';

export interface ReleaseFileEntry {
  sha256: string;
  bytes: number;
  type: string;
  tier: BlobTier;
}

export interface ReleaseManifest {
  format: typeof RELEASE_FORMAT;
  app: string;
  channel: string;
  note: string;
  files: Record<string, ReleaseFileEntry>;
  data: Record<string, unknown>;
}

export interface ChannelHistoryEntry {
  release: string;
  activated_at: string;
}

export interface ChannelPointer {
  format: typeof CHANNEL_FORMAT;
  release: string;
  history: ChannelHistoryEntry[];
}

export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

export function isValidChannel(value: unknown): value is string {
  return typeof value === 'string' && CHANNEL_RE.test(value);
}

export function isValidSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG_RE.test(value);
}

export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\')) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = value.split('/');
  return segments.every(seg => seg.length > 0 && seg !== '.' && seg !== '..');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseReleaseManifest(raw: unknown): ReleaseManifest {
  if (!isPlainObject(raw)) throw new Error('Release manifest must be an object');
  if (raw.format !== RELEASE_FORMAT) throw new Error(`Unsupported release format: ${String(raw.format)}`);
  if (!isValidSlug(raw.app)) throw new Error('Invalid app slug in release manifest');
  if (!isValidChannel(raw.channel)) throw new Error('Invalid channel in release manifest');
  const note = raw.note === undefined ? '' : raw.note;
  if (typeof note !== 'string' || note.length > 500) throw new Error('Invalid release note');
  if (!isPlainObject(raw.files)) throw new Error('Release files must be an object');
  const data = raw.data === undefined ? {} : raw.data;
  if (!isPlainObject(data)) throw new Error('Release data must be an object');

  const files: Record<string, ReleaseFileEntry> = {};
  for (const [path, entry] of Object.entries(raw.files)) {
    if (!isSafeRelativePath(path)) throw new Error(`Invalid file path in release: ${path}`);
    if (!isPlainObject(entry)) throw new Error(`Invalid file entry for ${path}`);
    if (!isSha256(entry.sha256)) throw new Error(`Invalid sha256 for ${path}`);
    if (typeof entry.bytes !== 'number' || !Number.isInteger(entry.bytes) || entry.bytes < 0) {
      throw new Error(`Invalid byte size for ${path}`);
    }
    if (typeof entry.type !== 'string' || entry.type.length === 0 || entry.type.length > 120) {
      throw new Error(`Invalid content type for ${path}`);
    }
    if (entry.tier !== 'r2' && entry.tier !== 'vault') {
      throw new Error(`Invalid storage tier for ${path}`);
    }
    files[path] = { sha256: entry.sha256, bytes: entry.bytes, type: entry.type, tier: entry.tier };
  }

  return { format: RELEASE_FORMAT, app: raw.app, channel: raw.channel, note, files, data };
}

export function parseChannelPointer(raw: unknown): ChannelPointer {
  if (!isPlainObject(raw)) throw new Error('Channel pointer must be an object');
  if (raw.format !== CHANNEL_FORMAT) throw new Error(`Unsupported channel format: ${String(raw.format)}`);
  if (!isSha256(raw.release)) throw new Error('Invalid active release digest');
  if (!Array.isArray(raw.history)) throw new Error('Channel history must be an array');

  const history: ChannelHistoryEntry[] = [];
  for (const item of raw.history.slice(0, MAX_CHANNEL_HISTORY)) {
    if (!isPlainObject(item) || !isSha256(item.release) || typeof item.activated_at !== 'string') {
      throw new Error('Invalid channel history entry');
    }
    history.push({ release: item.release, activated_at: item.activated_at });
  }
  return { format: CHANNEL_FORMAT, release: raw.release, history };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const child = value[key];
      if (child !== undefined) out[key] = sortKeys(child);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export async function computeReleaseId(manifest: ReleaseManifest): Promise<string> {
  const validated = parseReleaseManifest(manifest);
  return sha256Hex(canonicalJson(validated));
}

export function blobUrl(sha256: string, scope: 'app' | 'me' = 'app'): string {
  if (!isSha256(sha256)) throw new Error('Invalid blob digest');
  return `/api/blobs/${scope}/${sha256}`;
}
