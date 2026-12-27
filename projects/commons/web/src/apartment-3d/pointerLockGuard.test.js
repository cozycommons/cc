import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('keeps apartment and planner interaction free of pointer capture APIs that lock the cursor', () => {
  const blocked = ['request' + 'PointerLock', 'Pointer' + 'LockControls'];
  const files = ['apartment-3d', 'floor-planner', 'smart-home'].flatMap((dir) => {
    const root = join('src', dir);
    return readdirSync(root, { recursive: true })
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
      .filter((file) => dir !== 'smart-home' || /^(apartment3DScene|Apartment3DView|home3DAdapter)/.test(file))
      .map((file) => join(root, file));
  });
  expect(files.filter((file) => {
    const source = readFileSync(file, 'utf8');
    return blocked.some((token) => source.includes(token));
  })).toEqual([]);
});
