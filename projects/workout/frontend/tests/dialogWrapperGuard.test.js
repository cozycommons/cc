import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const uiDir = new URL('../src/components/ui/', import.meta.url);
const classStringLiteral = /(["'`])([^"'`]*\bfixed\b[^"'`]*)\1/g;

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function findFixedGridFitContentViolations(code) {
  const violations = [];
  for (const match of stripComments(code).matchAll(classStringLiteral)) {
    const tokens = new Set(match[2].trim().split(/\s+/));
    if (tokens.has('fixed') && tokens.has('grid') && tokens.has('h-fit')) {
      violations.push(match[2]);
    }
  }
  return violations;
}

test('UI overlay wrappers never combine fixed + grid + h-fit (WebKit stretches them to max-height)', async () => {
  const files = (await readdir(uiDir)).filter(file => file.endsWith('.jsx')).sort();
  const offenders = [];
  for (const file of files) {
    const code = await readFile(new URL(file, uiDir), 'utf8');
    for (const classes of findFixedGridFitContentViolations(code)) {
      offenders.push(`${file}: "${classes}"`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Do not combine "fixed", "grid", and "h-fit" on overlay panels (WebKit/iOS Safari stretches them to max-height; use "flex flex-col" instead):\n${offenders.join('\n')}`,
  );
});
