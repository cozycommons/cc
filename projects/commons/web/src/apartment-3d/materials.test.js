// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createStudioMaterials } from '@cozy/apartment-3d/materials.js';
import { ResourcePool } from '@cozy/apartment-3d/resources.js';

it('switches finishes in place and retains studio resources until unmount', () => {
  const resources = new ResourcePool();
  const mats = createStudioMaterials({ resources, theme: 'dark' });
  const { wall, woodFloor, glass } = mats;
  const dark = wall.color.clone(), walnut = woodFloor.color.clone();
  const owned = [...resources.counts.keys()].map((object) => vi.spyOn(object, 'dispose'));
  mats.setTheme('light');
  expect(wall.color.equals(dark)).toBe(false);
  expect(woodFloor.color.equals(walnut)).toBe(false);
  expect(glass.transparent).toBe(true);
  expect(glass.envMapIntensity).toBeGreaterThan(1);
  mats.setTheme('dark');
  expect(mats.wall).toBe(wall);
  expect(wall.color).toEqual(dark);
  expect(resources.counts.size).toBe(owned.length);
  resources.disposeAll();
  for (const dispose of owned) expect(dispose).toHaveBeenCalledOnce();
});
