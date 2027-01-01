import { readdir, readFile } from 'node:fs/promises';

const source = new URL('../src/', import.meta.url);
const errors = [];

async function checkEntry(path, patterns) {
  const css = await readFile(new URL(path, source), 'utf8');
  if (css.split(/\r?\n/, 1)[0] !== '@layer ui-sdk;') {
    errors.push(`src/${path}: Put @layer ui-sdk; on line 1, before Tailwind.`);
  }
  for (const [pattern, directive] of patterns) {
    if (!pattern.test(css)) errors.push(`src/${path}: Add ${directive}`);
  }
}

await checkEntry('index.css', [
  [/^\s*@import\s+["']\.\/design\/shadcn-theme\.css["'];/m, '@import "./design/shadcn-theme.css";'],
]);
await checkEntry('chat/chat.css', [
  [/^\s*@import\s+["']\.\.\/design\/shadcn-theme\.css["'];/m, '@import "../design/shadcn-theme.css";'],
  [/^\s*@import\s+["']\.\.\/design\/commons-theme\.css["'];/m, '@import "../design/commons-theme.css";'],
  [/^\s*@source\s+["']\.\/["'];/m, '@source "./";'],
  [/^\s*@source\s+["']\.\.\/components(?:\/ui)?\/?["'];/m, '@source "../components/ui";'],
]);

const ui = new URL('components/ui/', source);
const visualPrimitives = new Set(['badge.jsx', 'card.jsx', 'skeleton.jsx']);
const classStringLiteral = /(["'`])([^"'`]*\bfixed\b[^"'`]*)\1/g;

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function hasWebKitFixedGridFitContentBug(code) {
  for (const match of stripComments(code).matchAll(classStringLiteral)) {
    const tokens = new Set(match[2].trim().split(/\s+/));
    if (tokens.has('fixed') && tokens.has('grid') && tokens.has('h-fit')) return true;
  }
  return false;
}

for (const path of (await readdir(ui, { recursive: true })).sort()) {
  if (!path.endsWith('.jsx') || visualPrimitives.has(path)) continue;
  const code = await readFile(new URL(path, ui), 'utf8');
  if (!/^import\s+[\w\s{},*]+\s+from\s+["']@ui-sdk\/react(?:\/[^"']+)?["']/m.test(code)) {
    errors.push(`src/components/ui/${path}: Stay true to @ui-sdk/react in projects/commons/web/src/components/ui/. Put project-specific or custom hand-rolled components inside the project directory instead.`);
  }
  if (hasWebKitFixedGridFitContentBug(code)) {
    errors.push(`src/components/ui/${path}: Do not combine "fixed", "grid", and "h-fit" on an overlay panel. WebKit/iOS Safari stretches fixed grid + fit-content dialogs with top/bottom insets to max-height; use "flex flex-col" instead.`);
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
}
