#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CHANNEL_FORMAT,
  MAX_CHANNEL_HISTORY,
  RELEASE_FORMAT,
  canonicalJson,
  computeReleaseId,
  isSha256,
  isValidChannel,
  isValidSlug,
  parseChannelPointer,
  parseReleaseManifest,
} from '../packages/cozy-app/src/release.ts';

export const DEFAULT_BUDGET_BYTES = 500 * 1024 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const DEFAULT_KEEP_HISTORY = 2;

const MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.mp4': 'video/mp4',
};

export function guessContentType(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function sha256Bytes(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeKeyPath(key) {
  return key.split('/').map(encodeRfc3986).join('/');
}

export function signR2Request({
  method,
  url,
  headers = {},
  body = '',
  accessKeyId,
  secretAccessKey,
  now = new Date(),
}) {
  const parsed = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const payloadHash = sha256Bytes(body);

  const normalized = new Map();
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) normalized.set(k.toLowerCase(), String(v).trim());
  }
  normalized.set('host', parsed.host);
  normalized.set('x-amz-content-sha256', payloadHash);
  normalized.set('x-amz-date', amzDate);

  const sortedKeys = [...normalized.keys()].sort();
  const canonicalHeaders = sortedKeys.map(k => `${k}:${normalized.get(k)}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const queryPairs = [...parsed.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalRequest = [
    method.toUpperCase(),
    parsed.pathname,
    queryPairs,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Bytes(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const out = {};
  for (const [k, v] of normalized.entries()) out[k] = v;
  out.authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

const XML_NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXmlEntities(text) {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (_, hex, dec, named) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (dec) return String.fromCodePoint(parseInt(dec, 10));
    return XML_NAMED_ENTITIES[named];
  });
}

function parseXmlList(xml) {
  const contents = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1];
    const key = block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
    const size = Number(block.match(/<Size>(\d+)<\/Size>/)?.[1] ?? 0);
    if (key) {
      contents.push({ key: decodeXmlEntities(key), size });
    }
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  const rawToken = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? null;
  const nextToken = rawToken === null ? null : decodeXmlEntities(rawToken);
  return { contents, truncated, nextToken };
}

export function createR2Client({
  accountId,
  accessKeyId,
  secretAccessKey,
  bucket,
  endpoint,
  fetchImpl = globalThis.fetch,
}) {
  const base = (endpoint ?? `https://${accountId}.r2.cloudflarestorage.com`).replace(/\/$/, '');

  async function signedFetch(method, pathAndQuery, { body = '', headers = {} } = {}) {
    const url = `${base}/${encodeRfc3986(bucket)}${pathAndQuery}`;
    const signed = signR2Request({ method, url, headers, body, accessKeyId, secretAccessKey });
    return fetchImpl(url, {
      method,
      headers: signed,
      body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : body,
    });
  }

  return {
    bucket,
    async headObject(key) {
      const res = await signedFetch('HEAD', `/${encodeKeyPath(key)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 HEAD ${key} failed (${res.status})`);
      return { size: Number(res.headers.get('content-length') ?? 0) };
    },
    async getJson(key) {
      const res = await signedFetch('GET', `/${encodeKeyPath(key)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 GET ${key} failed (${res.status})`);
      return res.json();
    },
    async putObject(key, body, contentType) {
      const res = await signedFetch('PUT', `/${encodeKeyPath(key)}`, {
        body,
        headers: { 'content-type': contentType },
      });
      if (!res.ok) throw new Error(`R2 PUT ${key} failed (${res.status})`);
    },
    async deleteObject(key) {
      const res = await signedFetch('DELETE', `/${encodeKeyPath(key)}`);
      if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE ${key} failed (${res.status})`);
    },
    async listObjects(prefix = '') {
      const all = [];
      let token = null;
      do {
        const pairs = [['list-type', '2']];
        if (prefix) pairs.push(['prefix', prefix]);
        if (token) pairs.push(['continuation-token', token]);
        const qs = pairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
        const res = await signedFetch('GET', `?${qs}`);
        if (!res.ok) throw new Error(`R2 LIST ${prefix} failed (${res.status})`);
        const parsed = parseXmlList(await res.text());
        all.push(...parsed.contents);
        if (parsed.truncated && !parsed.nextToken) {
          throw new Error(`R2 LIST ${prefix} returned IsTruncated=true without NextContinuationToken`);
        }
        token = parsed.truncated ? parsed.nextToken : null;
      } while (token);
      return all;
    },
  };
}

function canonicalPath(targetPath) {
  try {
    return realpathSync.native ? realpathSync.native(targetPath) : realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

export function assertOutsideRepo(sourceDir, repoRoot) {
  const absSource = canonicalPath(sourceDir);
  const absRepo = canonicalPath(repoRoot);
  const rel = relative(absRepo, absSource);
  if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) {
    throw new Error(`Refusing to publish from inside public repo (${absRepo}). Keep private content outside the repository.`);
  }
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, base, out);
    } else if (entry.isFile()) {
      const rel = relative(base, full).split(sep).join('/');
      out.push({ full, rel });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function prepareRelease({
  slug,
  sourceDir,
  channel = 'live',
  repoRoot,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
}) {
  if (!isValidSlug(slug)) throw new Error(`Invalid app slug: ${slug}`);
  if (!isValidChannel(channel)) throw new Error(`Invalid channel: ${channel}`);
  if (repoRoot) assertOutsideRepo(sourceDir, repoRoot);

  const absSource = resolve(sourceDir);
  const releaseConfigPath = resolve(absSource, 'release.json');
  if (repoRoot) assertOutsideRepo(releaseConfigPath, repoRoot);
  const rawConfig = JSON.parse(readFileSync(releaseConfigPath, 'utf8'));
  const note = typeof rawConfig.note === 'string' ? rawConfig.note : '';
  const data = rawConfig.data && typeof rawConfig.data === 'object' && !Array.isArray(rawConfig.data)
    ? rawConfig.data
    : {};

  const files = {};
  const blobs = new Map();
  const filesRoot = resolve(absSource, 'files');

  let hasFilesDir = false;
  try {
    hasFilesDir = statSync(filesRoot).isDirectory();
  } catch {
    hasFilesDir = false;
  }

  if (hasFilesDir) {
    if (repoRoot) assertOutsideRepo(filesRoot, repoRoot);
    for (const { full, rel } of walkFiles(filesRoot)) {
      if (repoRoot) assertOutsideRepo(full, repoRoot);
      const bytes = readFileSync(full);
      if (bytes.byteLength > maxFileBytes) {
        throw new Error(`File ${rel} is ${bytes.byteLength} bytes, exceeding ${maxFileBytes}-byte R2 cap. Use vault tier instead.`);
      }
      const sha256 = sha256Bytes(bytes);
      const type = guessContentType(rel);
      files[rel] = { sha256, bytes: bytes.byteLength, type, tier: 'r2' };
      if (!blobs.has(sha256)) blobs.set(sha256, { bytes, type });
    }
  }

  if (Array.isArray(rawConfig.vault)) {
    for (const item of rawConfig.vault) {
      if (!item || typeof item !== 'object') throw new Error('Invalid vault entry in release.json');
      const rel = item.path;
      if (files[rel]) throw new Error(`Duplicate path in files and vault: ${rel}`);
      files[rel] = {
        sha256: item.sha256,
        bytes: item.bytes,
        type: item.type || guessContentType(rel),
        tier: 'vault',
      };
    }
  }

  const manifest = parseReleaseManifest({
    format: RELEASE_FORMAT,
    app: slug,
    channel,
    note,
    files,
    data,
  });
  const releaseId = await computeReleaseId(manifest);
  return { releaseId, manifest, blobs };
}

export async function dryRunRelease({
  slug,
  sourceDir,
  channel = 'live',
  repoRoot,
  r2 = null,
  budgetBytes = DEFAULT_BUDGET_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
}) {
  const { releaseId, manifest, blobs } = await prepareRelease({
    slug,
    sourceDir,
    channel,
    repoRoot,
    maxFileBytes,
  });

  let existingBytes = 0;
  let newBlobs = 0;
  let newBytes = 0;
  const existingKeys = new Set();

  if (r2) {
    const objs = await r2.listObjects('app/');
    for (const obj of objs) {
      existingKeys.add(obj.key);
      existingBytes += obj.size;
    }
  }

  for (const [sha, blob] of blobs.entries()) {
    if (!existingKeys.has(`app/${sha}`)) {
      newBlobs += 1;
      newBytes += blob.bytes.byteLength;
    }
  }

  const projectedBytes = existingBytes + newBytes;
  return {
    release: releaseId,
    app: slug,
    channel,
    file_count: Object.keys(manifest.files).length,
    r2_blobs: blobs.size,
    new_blobs: newBlobs,
    new_bytes: newBytes,
    existing_bytes: existingBytes,
    projected_bytes: projectedBytes,
    budget_bytes: budgetBytes,
    over_budget: projectedBytes > budgetBytes,
  };
}

export async function publishRelease({
  slug,
  sourceDir,
  channel = 'live',
  activate = true,
  prune = false,
  keep = DEFAULT_KEEP_HISTORY,
  repoRoot,
  r2,
  budgetBytes = DEFAULT_BUDGET_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  now = () => new Date().toISOString(),
}) {
  const { releaseId, manifest, blobs } = await prepareRelease({
    slug,
    sourceDir,
    channel,
    repoRoot,
    maxFileBytes,
  });

  const existingObjs = await r2.listObjects('app/');
  const existingByKey = new Map(existingObjs.map(o => [o.key, o.size]));
  let currentBytes = 0;
  for (const size of existingByKey.values()) currentBytes += size;

  const missing = [];
  let uploadBytes = 0;
  for (const [sha, blob] of blobs.entries()) {
    if (!existingByKey.has(`app/${sha}`)) {
      missing.push([sha, blob]);
      uploadBytes += blob.bytes.byteLength;
    }
  }

  if (currentBytes + uploadBytes > budgetBytes) {
    throw new Error(
      `Publish would reach ${currentBytes + uploadBytes} bytes, exceeding ${budgetBytes}-byte free-tier budget. Run prune first or shrink the release.`,
    );
  }

  for (const [sha, blob] of missing) {
    await r2.putObject(`app/${sha}`, blob.bytes, blob.type);
  }

  const manifestKey = `releases/${releaseId}.json`;
  const existed = (await r2.headObject(manifestKey)) !== null;
  if (!existed) {
    await r2.putObject(manifestKey, canonicalJson(manifest), 'application/json');
  }

  if (activate) {
    await activateRelease({ r2, channel, releasePrefix: releaseId, now });
  }

  let pruned = null;
  if (prune) {
    pruned = await pruneBlobs({ r2, keep, dryRun: false });
  }

  return {
    release: releaseId,
    created: !existed,
    uploaded_blobs: missing.length,
    uploaded_bytes: uploadBytes,
    activated: activate,
    ...(pruned ? { pruned } : {}),
  };
}

export async function activateRelease({
  r2,
  channel = 'live',
  releasePrefix,
  now = () => new Date().toISOString(),
}) {
  if (!isValidChannel(channel)) throw new Error(`Invalid channel: ${channel}`);
  let releaseId = releasePrefix;
  if (!isSha256(releaseId)) {
    const allReleases = await r2.listObjects('releases/');
    const matches = allReleases
      .map(o => o.key.replace(/^releases\//, '').replace(/\.json$/, ''))
      .filter(id => id.startsWith(releasePrefix));
    if (matches.length === 0) throw new Error(`No release matching prefix "${releasePrefix}"`);
    if (matches.length > 1) throw new Error(`Ambiguous release prefix "${releasePrefix}"`);
    releaseId = matches[0];
  } else {
    const exists = await r2.headObject(`releases/${releaseId}.json`);
    if (!exists) throw new Error(`Release not found: ${releaseId}`);
  }

  const channelKey = `channels/${channel}.json`;
  const existingRaw = await r2.getJson(channelKey);
  const existing = existingRaw ? parseChannelPointer(existingRaw) : null;
  const entry = { release: releaseId, activated_at: now() };
  const prevHistory = existing ? existing.history : [];
  const nextHistory = [entry, ...prevHistory.filter((h, i) => !(i === 0 && h.release === releaseId))].slice(
    0,
    MAX_CHANNEL_HISTORY,
  );
  const nextPointer = parseChannelPointer({
    format: CHANNEL_FORMAT,
    release: releaseId,
    history: nextHistory,
  });
  await r2.putObject(channelKey, JSON.stringify(nextPointer, null, 2), 'application/json');
  return nextPointer;
}

export async function rollbackRelease({
  r2,
  channel = 'live',
  now = () => new Date().toISOString(),
}) {
  if (!isValidChannel(channel)) throw new Error(`Invalid channel: ${channel}`);
  const raw = await r2.getJson(`channels/${channel}.json`);
  if (!raw) throw new Error(`No channel pointer found for "${channel}"`);
  const pointer = parseChannelPointer(raw);
  const previous = pointer.history.find(h => h.release !== pointer.release);
  if (!previous) throw new Error(`No previous release available to roll back on "${channel}"`);
  return activateRelease({ r2, channel, releasePrefix: previous.release, now });
}

export async function listChannel({ r2, channel = 'live' }) {
  if (!isValidChannel(channel)) throw new Error(`Invalid channel: ${channel}`);
  const raw = await r2.getJson(`channels/${channel}.json`);
  if (!raw) return { channel, active: null, history: [] };
  const pointer = parseChannelPointer(raw);
  const details = [];
  for (const item of pointer.history) {
    const m = await r2.getJson(`releases/${item.release}.json`);
    const fileEntries = m && m.files ? Object.values(m.files) : [];
    const r2Bytes = fileEntries.filter(f => f.tier === 'r2').reduce((acc, f) => acc + f.bytes, 0);
    details.push({
      release: item.release,
      activated_at: item.activated_at,
      active: item.release === pointer.release,
      files: fileEntries.length,
      r2_bytes: r2Bytes,
      note: m?.note ?? '',
    });
  }
  return { channel, active: pointer.release, history: details };
}

export async function pruneBlobs({ r2, keep = DEFAULT_KEEP_HISTORY, dryRun = false }) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error('keep must be a positive integer');
  const channelObjs = await r2.listObjects('channels/');
  const keptReleases = new Set();

  for (const obj of channelObjs) {
    const raw = await r2.getJson(obj.key);
    if (!raw) continue;
    const pointer = parseChannelPointer(raw);
    keptReleases.add(pointer.release);
    for (const entry of pointer.history.slice(0, keep)) {
      keptReleases.add(entry.release);
    }
  }

  const keptShas = new Set();
  for (const relId of keptReleases) {
    const rawManifest = await r2.getJson(`releases/${relId}.json`);
    if (!rawManifest) continue;
    const manifest = parseReleaseManifest(rawManifest);
    for (const file of Object.values(manifest.files)) {
      if (file.tier === 'r2') keptShas.add(file.sha256);
    }
  }

  // Delete unreferenced release manifests before leaf blobs (exact inverse of publish) so an interrupted prune cannot leave dangling manifests.
  const allReleases = await r2.listObjects('releases/');
  const deletedReleases = [];
  for (const obj of allReleases) {
    const relId = obj.key.replace(/^releases\//, '').replace(/\.json$/, '');
    if (!keptReleases.has(relId)) {
      if (!dryRun) await r2.deleteObject(obj.key);
      deletedReleases.push(relId);
    }
  }

  const allBlobs = await r2.listObjects('app/');
  const deletedBlobs = [];
  let reclaimedBytes = 0;
  for (const obj of allBlobs) {
    const sha = obj.key.slice(4);
    if (!keptShas.has(sha)) {
      if (!dryRun) await r2.deleteObject(obj.key);
      deletedBlobs.push(sha);
      reclaimedBytes += obj.size;
    }
  }

  return {
    dry_run: dryRun,
    kept_releases: keptReleases.size,
    kept_blobs: keptShas.size,
    deleted_blobs: deletedBlobs.length,
    deleted_releases: deletedReleases.length,
    reclaimed_bytes: reclaimedBytes,
  };
}

function detectRepoRoot() {
  const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    return execFileSync('git', ['-C', scriptRoot, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  } catch {
    return scriptRoot;
  }
}

export function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer byte count, got ${JSON.stringify(raw)}`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function r2FromEnv(slug) {
  const accountId = process.env.COZY_R2_ACCOUNT_ID;
  const accessKeyId = process.env.COZY_R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.COZY_R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('Set COZY_R2_ACCOUNT_ID, COZY_R2_ACCESS_KEY_ID, and COZY_R2_SECRET_ACCESS_KEY in the environment.');
  }
  const bucket = process.env.COZY_R2_BUCKET || `cozy-${slug}-blobs`;
  return createR2Client({
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    endpoint: process.env.COZY_R2_ENDPOINT,
  });
}

function parseCliArgs(argv) {
  const [slug, command, ...rest] = argv;
  const flags = { channel: 'live', activate: true, prune: false, keep: DEFAULT_KEEP_HISTORY, dryRun: false };
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--channel') flags.channel = rest[++i];
    else if (arg === '--no-activate') flags.activate = false;
    else if (arg === '--prune') flags.prune = true;
    else if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--keep') flags.keep = Number(rest[++i]);
    else positional.push(arg);
  }
  return { slug, command, positional, flags };
}

async function main() {
  const { slug, command, positional, flags } = parseCliArgs(process.argv.slice(2));
  if (!slug || !command) {
    console.error(
      'Usage: cozy:publish -- <slug> <dry-run|publish|list|activate|rollback|prune> [args] [--channel live] [--no-activate] [--prune] [--keep 2]',
    );
    process.exit(2);
  }
  const repoRoot = detectRepoRoot();
  const budgetBytes = parsePositiveIntEnv('COZY_BLOBS_BUDGET_BYTES', DEFAULT_BUDGET_BYTES);
  const maxFileBytes = parsePositiveIntEnv('COZY_BLOBS_MAX_FILE_BYTES', DEFAULT_MAX_FILE_BYTES);

  let result;
  if (command === 'dry-run') {
    const dir = positional[0];
    if (!dir) throw new Error('Specify a source directory for dry-run');
    const hasCreds = Boolean(
      process.env.COZY_R2_ACCOUNT_ID && process.env.COZY_R2_ACCESS_KEY_ID && process.env.COZY_R2_SECRET_ACCESS_KEY,
    );
    result = await dryRunRelease({
      slug,
      sourceDir: dir,
      channel: flags.channel,
      repoRoot,
      r2: hasCreds ? r2FromEnv(slug) : null,
      budgetBytes,
      maxFileBytes,
    });
  } else if (command === 'publish') {
    const dir = positional[0];
    if (!dir) throw new Error('Specify a source directory for publish');
    result = await publishRelease({
      slug,
      sourceDir: dir,
      channel: flags.channel,
      activate: flags.activate,
      prune: flags.prune,
      keep: flags.keep,
      repoRoot,
      r2: r2FromEnv(slug),
      budgetBytes,
      maxFileBytes,
    });
  } else if (command === 'list') {
    result = await listChannel({ r2: r2FromEnv(slug), channel: flags.channel });
  } else if (command === 'activate') {
    const prefix = positional[0];
    if (!prefix) throw new Error('Specify a release digest or prefix for activate');
    result = await activateRelease({ r2: r2FromEnv(slug), channel: flags.channel, releasePrefix: prefix });
  } else if (command === 'rollback') {
    result = await rollbackRelease({ r2: r2FromEnv(slug), channel: flags.channel });
  } else if (command === 'prune') {
    result = await pruneBlobs({ r2: r2FromEnv(slug), keep: flags.keep, dryRun: flags.dryRun });
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
