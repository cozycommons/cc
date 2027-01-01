import FILE_PLAN from './file_plan.json' with { type: 'json' };

// Which 1 MB parts of the game's files a player reads in the first seconds of a map.
// Recorded from first visits; the game asks for exactly these parts under exactly these names (web_io.cpp).
export const PART_BYTES = FILE_PLAN.part_bytes;
export const STORE = 'cozy-bo1-fridge-v1';
export const KEEP_BYTES = 1.5e9;

const MULTIPLAYER_FILES = FILE_PLAN.mode_files.mp;
const ZOMBIES_FILES = FILE_PLAN.mode_files.zm;

const mapFiles = (mode, map) => (mode === 'mp' ? [...MULTIPLAYER_FILES, ['game', `${map}.ff`]] : [
  ...ZOMBIES_FILES,
  ...(map === 'zombietron' ? [] : [['update', 'img_patch.pak', '0-1'], ['update', 'common_zombie_patch.ff'], ['game', 'common_zombie.ff']]),
  ['game', `${map}_load.bik`],
  ['update', `${map}_patch.ff`],
  ['game', `${map}.ff`],
]);

// The big shared files, and the parts each map reads from them, in this order. Pictures come last:
// Zombies reads most of them after the player is in the game.
const BIG_FILES = FILE_PLAN.big_files;
const NEW_MAP = FILE_PLAN.default_parts;
const MAP_PARTS = FILE_PLAN.maps;

const expand = (ranges) => ranges.split(' ').flatMap((range) => {
  const [first, last = first] = range.split('-').map(Number);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
});

// Without its own list the game still loads the rest of that map itself.
export const knowsMap = (map) => Object.hasOwn(MAP_PARTS, map);

export const knows = (mode, map) => (mode === 'mp' && /^mp_[a-z]+$/.test(map || ''))
  || (mode === 'zm' && map?.startsWith('zombie') && knowsMap(map));

export const nameOf = (sha256, start, length) => `https://bo1-range-cache.local/${encodeURIComponent(sha256)}/${start}-${length}`;

export function readName(url) {
  const [, sha256, , length] = /^https:\/\/bo1-range-cache\.local\/([^/]+)\/(\d+)-(\d+)$/.exec(url) || [];
  return sha256 ? { sha256, length: Number(length) } : null;
}

export const bytesOf = (names) => names.reduce((sum, name) => sum + (readName(name)?.length || 0), 0);

// manifests: { game: [{ path, size, sha256 }], update: [...] }
export function partsFor(manifests, mode, map) {
  if (!knows(mode, map)) return [];
  const wanted = [
    ...mapFiles(mode, map),
    ...(knowsMap(map) ? MAP_PARTS[map] : NEW_MAP).map((ranges, i) => ['game', BIG_FILES[i], ranges]),
  ];
  const files = wanted.map(([area, path]) => manifests[area]?.find((f) => f.path === path && f.sha256));
  if (!files.every(Boolean)) return [];
  return wanted.flatMap(([area, path, ranges], at) => {
    const file = files[at];
    const count = Math.ceil(file.size / PART_BYTES);
    const indexes = ranges ? expand(ranges).filter((i) => i < count) : Array.from({ length: count }, (_, i) => i);
    return indexes.map((i) => {
      const start = i * PART_BYTES;
      const length = Math.min(PART_BYTES, file.size - start);
      return { area, path, sha256: file.sha256, start, length, total: file.size, name: nameOf(file.sha256, start, length) };
    });
  });
}

// Oldest download first, files from an earlier version of the game before that, and never a part this map needs.
export function partsToDrop(names, parts, manifests, limit = KEEP_BYTES) {
  const needed = new Set(parts.map((p) => p.name));
  const current = new Set(Object.values(manifests).flat().map((f) => f.sha256));
  const kept = names.map((name) => ({ name, ...readName(name) })).filter((p) => p.sha256);
  const have = new Set(names);
  let bytes = kept.reduce((sum, p) => sum + p.length, 0)
    + parts.reduce((sum, p) => sum + (have.has(p.name) ? 0 : p.length), 0);
  const spare = kept.filter((p) => !needed.has(p.name));
  const drop = [];
  for (const part of [...spare.filter((p) => !current.has(p.sha256)), ...spare.filter((p) => current.has(p.sha256))]) {
    if (bytes <= limit) break;
    drop.push(part.name);
    bytes -= part.length;
  }
  return drop;
}

const PART_NAME = /^https:\/\/bo1-range-cache\.local\/([^/]+)\/\d+-\d+$/;

async function listFiles(base, headers, signal) {
  const reply = await fetch(`${base.replace(/\/*$/, '/')}manifest.json`, { signal, headers, credentials: 'omit' });
  return reply.ok ? (await reply.json()).files || [] : null;
}

// Removes the parts of files that are in neither list any more. Without both lists nothing goes, because a part in use
// would then look old.
export async function pruneParts({ token, gameUrl, updateUrl }) {
  if (typeof caches === 'undefined' || !token || !gameUrl || !updateUrl) return 0;
  const headers = { 'X-Cozy-Fridge-Token': token };
  const lists = await Promise.all([gameUrl, updateUrl].map((base) => listFiles(base, headers)));
  if (!lists.every((files) => files?.length && files.every(({ sha256 }) => sha256))) return 0;
  const current = new Set(lists.flat().map(({ sha256 }) => encodeURIComponent(sha256)));
  const store = await caches.open(STORE);
  const old = (await store.keys()).filter(({ url }) => {
    const part = PART_NAME.exec(url);
    return part && !current.has(part[1]);
  });
  for (const { url } of old) await store.delete(url);
  return old.length;
}

const SOLO_PREFETCH_AT_ONCE = 4;
const SOLO_PREFETCH_SPARE_BYTES = 200e6;
const REFUSED = new Set([401, 403, 429]);
const SOLO_MAP_RE = /^zombie[a-z0-9_]{1,25}$/;
const MP_MAP_RE = /^mp_[a-z0-9_]{1,29}$/;

function expandWanted(manifests, wanted) {
  const out = [];
  for (const [area, path, ranges] of wanted) {
    const file = manifests[area]?.find((f) => f.path === path && f.sha256);
    if (!file) continue;
    const count = Math.ceil(file.size / PART_BYTES);
    const indexes = ranges ? expand(ranges).filter((i) => i < count) : Array.from({ length: count }, (_, i) => i);
    for (const i of indexes) {
      const start = i * PART_BYTES;
      const length = Math.min(PART_BYTES, file.size - start);
      out.push({ area, path, sha256: file.sha256, start, length, total: file.size, name: nameOf(file.sha256, start, length) });
    }
  }
  return out;
}

// Critical boot + zone files a solo Zombies player reads before gameplay, ahead of frontend.ff and scenery pictures.
export function soloBootParts(manifests, map, { skipIntro = false } = {}) {
  if (!SOLO_MAP_RE.test(map || '')) return [];
  const wanted = [
    ['game', 'default.xex'],
    ['update', 'default.xexp'],
    ['update', 'patch.ff'],
    ['game', 'code_post_gfx.ff'],
    ['game', 'snd_dev.english.pak'],
    ['game', 'snd_dev.all.pak'],
    ...(map === 'zombietron' ? [] : [['update', 'img_patch.pak', '0-1'], ['update', 'common_zombie_patch.ff'], ['game', 'common_zombie.ff']]),
    ['update', `${map}_patch.ff`],
    ['game', `${map}.ff`],
    ['game', `${map}_load.bik`, ...(skipIntro ? ['0-1'] : [])],
    ...(knowsMap(map) ? MAP_PARTS[map] : NEW_MAP).slice(0, 3).map((ranges, i) => ['game', BIG_FILES[i], ranges]),
  ];
  return expandWanted(manifests, wanted);
}

// Critical boot + zone + pak blocks an MP player reads for a map.
export function mpBootParts(manifests, map) {
  if (!MP_MAP_RE.test(map || '')) return [];
  const wanted = [
    ...MULTIPLAYER_FILES,
    ['game', `${map}.ff`],
    ...(knowsMap(map) ? MAP_PARTS[map] : NEW_MAP).map((ranges, i) => ['game', BIG_FILES[i], ranges]),
  ];
  return expandWanted(manifests, wanted);
}

// Prefetches missing boot + map blocks into the game's own Range Cache API store during WASM compile or post-match breaks.
async function fetchMapParts(
  {
    token,
    mode = 'zm',
    map,
    skipIntro = false,
    gameUrl = '/arcade/bo1/fridge/game/',
    updateUrl = '/arcade/bo1/fridge/update/',
    onProgress = null,
  },
  signal,
) {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const validMap = mode === 'mp' ? MP_MAP_RE.test(map || '') : SOLO_MAP_RE.test(map || '');
  if (typeof caches === 'undefined' || !token || !validMap) return { total: 0, fetched: 0 };
  if (nav?.userAgentData?.mobile || nav?.connection?.saveData || nav?.connection?.type === 'cellular') return { total: 0, fetched: 0 };
  const baseFor = (url) => (url.endsWith('/') ? url : `${url}/`);
  const bases = { game: baseFor(gameUrl), update: baseFor(updateUrl) };
  const headers = { 'X-Cozy-Fridge-Token': token };
  const [game, update] = await Promise.all([
    listFiles(bases.game, headers, signal).then((files) => files || []),
    listFiles(bases.update, headers, signal).then((files) => files || [], () => []),
  ]);
  const parts = mode === 'mp' ? mpBootParts({ game, update }, map) : soloBootParts({ game, update }, map, { skipIntro });
  if (!parts.length || signal?.aborted) return { total: 0, fetched: 0 };
  const totalBytes = parts.reduce((sum, part) => sum + part.length, 0);
  const store = await caches.open(STORE);
  const have = new Set((await store.keys()).map((request) => request.url));
  const missing = parts.filter((part) => !have.has(part.name));
  const missingBytes = missing.reduce((sum, part) => sum + part.length, 0);
  let doneBytes = totalBytes - missingBytes;
  let doneParts = parts.length - missing.length;
  const report = () => {
    try {
      onProgress?.({ doneBytes, totalBytes, doneParts, totalParts: parts.length });
    } catch { /* caller callback errors must not stop prefetch */ }
  };
  report();
  if (!missing.length || signal?.aborted) return { total: parts.length, fetched: 0 };
  if (nav?.storage?.estimate) {
    const { quota = Infinity, usage = 0 } = await nav.storage.estimate();
    if (quota - usage < missingBytes + SOLO_PREFETCH_SPARE_BYTES) return { total: parts.length, fetched: 0 };
  }
  const queue = [...missing];
  let fetched = 0;
  let stopped = false;
  await Promise.all(Array.from({ length: SOLO_PREFETCH_AT_ONCE }, async () => {
    for (let part = queue.shift(); part && !stopped && !signal?.aborted; part = queue.shift()) {
      // The game stores what it reads itself.
      if (await store.match(part.name)) {
        doneBytes += part.length;
        doneParts += 1;
        report();
        continue;
      }
      const encoded = part.path.split('/').map(encodeURIComponent).join('/');
      const reply = await fetch(`${bases[part.area]}${encoded}`, {
        signal,
        credentials: 'omit',
        headers: { ...headers, Range: `bytes=${part.start}-${part.start + part.length - 1}` },
      }).catch(() => null);
      if (reply && REFUSED.has(reply.status)) stopped = true;
      if (!reply || reply.status !== 206) continue;
      const bytes = await reply.arrayBuffer().catch(() => null);
      const tag = (reply.headers.get('ETag') || '').replace(/^W\//, '').replaceAll('"', '');
      if (!bytes || bytes.byteLength !== part.length || tag !== part.sha256) continue;
      try {
        await store.put(part.name, new Response(bytes, {
          headers: { 'Content-Type': 'application/octet-stream', 'X-Total-Size': String(part.total) },
        }));
        fetched += 1;
        doneBytes += part.length;
        doneParts += 1;
        report();
      } catch {
        stopped = true;
      }
    }
  }));
  return { total: parts.length, fetched };
}

// One tab at a time, since they all fill the same store.
export function prefetchMapParts(options, signal) {
  const locks = typeof navigator === 'undefined' ? null : navigator.locks;
  if (!locks) return fetchMapParts(options, signal);
  return locks.request('cozy-bo1-prefetch', { ifAvailable: true }, (lock) => (lock ? fetchMapParts(options, signal) : { total: 0, fetched: 0 }));
}

export function prefetchSoloParts(options, signal) {
  return prefetchMapParts({ ...options, mode: 'zm' }, signal);
}
