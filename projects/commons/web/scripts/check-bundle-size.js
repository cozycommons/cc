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

// Fantasy has its own document (fantasy.html), so only code Fantasy uses counts here.
// Follow static imports only. Dynamic auth and chart imports are intentionally deferred.
// Include the tiny auth facade: Fantasy requests it on mount, even anonymously.
const { readFile } = await import('node:fs/promises');
const { gzipSync } = await import('node:zlib');
const manifest = JSON.parse(await readFile('dist/.vite/manifest.json', 'utf8'));
const closure = new Set();
function visit(key) {
  if (closure.has(key)) return;
  if (!manifest[key]) throw new Error(`Missing manifest entry: ${key}`);
  closure.add(key);
  for (const dependency of manifest[key].imports || []) visit(dependency);
}
for (const root of ['fantasy.html', 'src/fantasy/auth.js']) visit(root);
const forbidden = [...closure].filter(key => /supabase|recharts|^index\.html$|src\/(dice|trips|crowdset|design)\/|\.\.\/design\//i.test(key));
if (forbidden.length) throw new Error(`Anonymous Fantasy imports deferred code: ${forbidden.join(', ')}`);
const initialFiles = new Set();
for (const key of closure) {
  initialFiles.add(manifest[key].file);
  for (const css of manifest[key].css || []) initialFiles.add(css);
}
const totals = { js: 0, css: 0 };
for (const file of initialFiles) {
  const extension = path.extname(file).slice(1);
  if (extension in totals) totals[extension] += gzipSync(await readFile(path.join('dist', file)), { level: 9 }).length;
}
const limits = { js: 107 * 1024, css: 25 * 1024 };
if (totals.js > limits.js || totals.css > limits.css) {
  throw new Error(`Anonymous Fantasy gzip budget exceeded: ${JSON.stringify(totals)} (limits: ${JSON.stringify(limits)})`);
}
console.log(
  `Anonymous Fantasy static closure passed: gzip-9 JS ${totals.js}/${limits.js} bytes (${limits.js - totals.js} B headroom); CSS ${totals.css}/${limits.css} bytes (${limits.css - totals.css} B headroom).`,
);
