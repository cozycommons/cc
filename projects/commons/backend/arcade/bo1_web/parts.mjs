// Which 1 MB parts of the game's files a player reads before standing in a Multiplayer match.
// Recorded from first visits; the game asks for exactly these parts under exactly these names (web_io.cpp).
export const PART_BYTES = 1048576;
export const STORE = 'cozy-bo1-fridge-v1';
export const KEEP_BYTES = 1.5e9;

const MULTIPLAYER_FILES = [
  ['game', 'default_mp.xex'],
  ['update', 'default_mp.xexp'],
  ['update', 'patch_mp.ff'],
  ['update', 'img_patch.pak', '0'],
  ['game', 'code_post_gfx_mp.ff'],
  ['game', 'images_low.pak', '0-1 5 8-13 22-42 45-61'],
  ['game', 'snd.english.pak', '0 61'],
  ['game', 'snd.all.pak', '0 24-25 366 621-622 643 645 654'],
  ['game', 'snd_dev.english.pak'],
  ['game', 'snd_dev.all.pak'],
  ['update', 'patch_ui_mp.ff'],
  ['game', 'ui_mp.ff'],
  ['game', 'common_mp.ff'],
  ['game', 'ui_viewer_mp.ff'],
];

const MAP_IMAGES = {
  mp_nuked: '0 4-5 39-41 217 235-236 245 249-250 254-256 259 363-367 371-372 645 649-650 691-692 747 770-772 782-783'
    + ' 844-845 868-869 903 968-969 976 983 1044 1048-1050 1059-1060 1239 1265-1266 1272 1276-1277 1280 1299 1305 1308'
    + ' 1347-1348 1384-1387 1445 1525 1626 1638-1639 1704 1721 1783-1786 1790-1791 1798-1805',
};

const expand = (ranges) => ranges.split(' ').flatMap((range) => {
  const [first, last = first] = range.split('-').map(Number);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
});

export const knows = (mode, map) => mode === 'mp' && /^mp_[a-z]+$/.test(map || '');

// Without a picture list the game still loads that map's pictures itself.
export const knowsPictures = (map) => Object.hasOwn(MAP_IMAGES, map);

export const nameOf = (sha256, start, length) => `https://bo1-range-cache.local/${encodeURIComponent(sha256)}/${start}-${length}`;

export function readName(url) {
  const [, sha256, , length] = /^https:\/\/bo1-range-cache\.local\/([^/]+)\/(\d+)-(\d+)$/.exec(url) || [];
  return sha256 ? { sha256, length: Number(length) } : null;
}

// manifests: { game: [{ path, size, sha256 }], update: [...] }
export function partsFor(manifests, mode, map) {
  if (!knows(mode, map)) return [];
  const wanted = [
    ...MULTIPLAYER_FILES,
    ['game', `${map}.ff`],
    ...(MAP_IMAGES[map] ? [['game', 'images.pak', MAP_IMAGES[map]]] : []),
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
