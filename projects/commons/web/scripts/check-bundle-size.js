import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const assetsDirectory = path.resolve('dist/assets');
const maximumChunkBytes = 500 * 1024;
const files = (await readdir(assetsDirectory)).filter((file) => file.endsWith('.js'));
const sizes = await Promise.all(files.map(async (file) => ({
  file,
  bytes: (await stat(path.join(assetsDirectory, file))).size,
})));
const oversized = sizes.filter(({ bytes }) => bytes > maximumChunkBytes);

if (oversized.length > 0) {
  for (const { file, bytes } of oversized) {
    console.error(`${file} is ${(bytes / 1024).toFixed(1)} KiB (limit: ${maximumChunkBytes / 1024} KiB)`);
  }
  process.exit(1);
}

console.log(
  `Bundle budget passed: ${files.length} JavaScript chunks; all chunks are at most 500 KiB.`,
);

// Follow static imports only. Dynamic route, auth and chart imports are intentionally deferred.
const { readFile } = await import('node:fs/promises');
const { gzipSync } = await import('node:zlib');
const manifest = JSON.parse(await readFile('dist/.vite/manifest.json', 'utf8'));

function staticClosure(roots) {
  const closure = new Set();
  function visit(key) {
    if (closure.has(key)) return;
    if (!manifest[key]) throw new Error(`Missing manifest entry: ${key}`);
    closure.add(key);
    for (const dependency of manifest[key].imports || []) visit(dependency);
  }
  roots.forEach(visit);
  return closure;
}

async function gzipTotals(closure) {
  const files = new Set([...closure].flatMap(key => [manifest[key].file, ...(manifest[key].css || [])]));
  const totals = { js: 0, css: 0 };
  for (const file of files) {
    const extension = path.extname(file).slice(1);
    if (extension in totals) totals[extension] += gzipSync(await readFile(path.join('dist', file)), { level: 9 }).length;
  }
  return totals;
}

const exceeds = (totals, limits) => totals.js > limits.js || totals.css > limits.css;
const describe = (totals, limits) => ['js', 'css']
  .map(type => `${type.toUpperCase()} ${totals[type]}/${limits[type]} bytes (${limits[type] - totals[type]} B headroom)`).join('; ');

// Fantasy has its own document (fantasy.html), so only code Fantasy uses counts here.
// Include the tiny auth facade: Fantasy requests it on mount, even anonymously.
const fantasy = staticClosure(['fantasy.html', 'src/fantasy/auth.js']);
const forbidden = [...fantasy].filter(key => /supabase|recharts|^index\.html$|src\/(dice|trips|crowdset|design)\/|\.\.\/design\//i.test(key));
if (forbidden.length) throw new Error(`Anonymous Fantasy imports deferred code: ${forbidden.join(', ')}`);
const fantasyLimits = { js: 107 * 1024, css: 25 * 1024 };
const fantasyTotals = await gzipTotals(fantasy);

// Every other page loads the shared entry before its own route.
const sharedLimits = { js: 92 * 1024, css: 11 * 1024 };
const sharedTotals = await gzipTotals(staticClosure(['index.html']));

console.log(`Anonymous Fantasy static closure: gzip-9 ${describe(fantasyTotals, fantasyLimits)}.`);
console.log(`Shared entry static closure: gzip-9 ${describe(sharedTotals, sharedLimits)}.`);
// scripts/arcade-staging/stack.py turns these two errors into warnings, matching on their first words.
if (exceeds(fantasyTotals, fantasyLimits)) {
  throw new Error(`Anonymous Fantasy gzip budget exceeded: ${describe(fantasyTotals, fantasyLimits)}`);
}
if (exceeds(sharedTotals, sharedLimits)) {
  throw new Error(`Shared entry gzip budget exceeded: ${describe(sharedTotals, sharedLimits)}`);
}
