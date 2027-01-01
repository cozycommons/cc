// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('keeps apartment and planner interaction free of pointer capture APIs that lock the cursor', () => {
  const blocked = ['request' + 'PointerLock', 'Pointer' + 'LockControls'];
  const files = ['../../../packages/apartment-3d', 'src/floor-planner', 'src/smart-home'].flatMap((root) => {
    const sources = readdirSync(root, { recursive: true })
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
      .filter((file) => root !== 'src/smart-home' || /^(apartment3DScene|Apartment3DView|home3DAdapter)/.test(file))
      .map((file) => join(root, file));
    expect(sources).not.toEqual([]);
    return sources;
  });
  expect(files.filter((file) => {
    const source = readFileSync(file, 'utf8');
    return blocked.some((token) => source.includes(token));
  })).toEqual([]);
});
