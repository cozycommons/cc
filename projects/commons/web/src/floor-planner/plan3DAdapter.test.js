// @vitest-environment node
import { expect, it } from 'vitest';
import { createInitialScene } from './initialScene';
import { plan3DAdapter } from './plan3DAdapter';
import { closedFloors } from '@cozy/apartment-3d/architecture.js';
import { splitWalls } from '@cozy/apartment-3d/segments.js';

it('keeps all measured template geometry and repairs both perpendicular door hosts without editing v2', () => {
  const scene = createInitialScene();
  const before = structuredClone(scene);
  const model = plan3DAdapter(scene);
  expect(scene).toEqual(before);
  expect(model.walls).toHaveLength(56);
  expect(model.openings).toHaveLength(16);
  expect(model.furniture).toHaveLength(7);
  expect(model.openings.filter((o) => o.kind === 'window').map((o) => o.sill)).toEqual([4 * 0.0254, 8 * 0.0254]);
  const sections = splitWalls(model);
  expect(closedFloors(sections).length).toBeGreaterThanOrEqual(3);
  const sharedDoor = model.openings.find((o) => o.id.startsWith('32FE7'));
  const crossing = sections.filter((section) => Math.abs(section.x - sharedDoor.x) < 0.05 &&
    Math.abs(section.z - sharedDoor.z) < section.width / 2 && Math.abs(section.normal.x) > 0.99);
  expect(crossing).toHaveLength(1);
  expect(crossing[0].opening).toBe(sharedDoor);
  for (const [door, host] of [['84A0F', '6DD91'], ['1818F', '2CDEA']]) {
    const opening = model.openings.find((o) => o.id.startsWith(door));
    expect(opening.hostWallId.startsWith(host)).toBe(true);
    expect(sections.filter((s) => s.opening === opening).reduce((sum, s) => sum + s.width, 0)).toBeCloseTo(opening.width);
  }
  expect(sections.reduce((total, section) => total + section.width, 0))
    .toBeLessThan(model.walls.reduce((total, wall) => total + wall.width, 0) - 4);
  expect(model.furniture.every((f) => f.elevation >= 0)).toBe(true);
  expect(model.furniture.find((f) => f.kind === 'stove').rotation).toBeCloseTo(-201 * Math.PI / 180);
});

it('handles arbitrary angles, missing hosts and absent vertical measurements', () => {
  const wall = { id: 'b', type: 'wall', x: 30, y: 42, rotation: 37, length: 60 };
  const window = { ...wall, type: 'opening', kind: 'window', width: 18, hostWallId: 'deleted', id: 'w' };
  const model = plan3DAdapter({ elements: [wall, window] });
  expect(model.walls[0]).toMatchObject({ x: 30 * 0.0254, z: 42 * 0.0254, height: 96 * 0.0254 });
  expect(model.openings[0]).toMatchObject({ hostWallId: 'b', sill: 36 * 0.0254, height: 48 * 0.0254 });
  expect(plan3DAdapter({ elements: [window] }).openings).toEqual([]);
  expect(plan3DAdapter({ elements: [wall, { ...window, y: 52 }] }).openings).toEqual([]);
  expect(plan3DAdapter({ elements: [] }).bounds.maxZ).toBeCloseTo(3.048);
});

it('accepts a two-inch snap but skips a cut midway between separate parallel walls', () => {
  const wall = { id: 'a', type: 'wall', x: 0, y: 2, length: 120 };
  const door = { id: 'd', type: 'opening', x: 0, y: 0, width: 32, kind: 'door' };
  expect(plan3DAdapter({ elements: [wall, door] }).openings[0].height).toBeCloseTo(80 * 0.0254);
  expect(plan3DAdapter({ elements: [wall, { ...wall, id: 'b', y: -2 }, door] }).openings).toEqual([]);
});
