import { Scene, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { createChase } from './rhinoChase';

it.each([true, false])('only a keyboard collision triggers rhythm (dodge = %s)', (dodge) => {
  const chase = createChase(new Scene());
  const pos = new Vector3();
  chase.reset(pos);
  const advance = (frames) => {
    for (let i = 0; i < frames; i++) chase.step(1 / 60, pos, [{ y: 0 }], 1, true);
  };
  advance(400);
  expect(chase.slowed).toBe(true);
  expect(chase.consumeHit()).toBe(false);
  advance(310);
  expect(chase.slowed).toBe(false);
  expect(chase.message).toMatch(/keyboard/);
  if (dodge) pos.x += 3;
  advance(90);
  expect(chase.consumeHit()).toBe(!dodge);
  expect(chase.consumeHit()).toBe(false);
  chase.dispose();
});

it.each([
  [0, 100],
  [89.99, 100],
  [90, 75],
  [-90, 75],
  [91, 75],
  [180, 75],
])('uses the course-relative bearing at %s degrees', (deg, hp) => {
  const chase = createChase(new Scene()),
    pos = new Vector3();
  chase.reset(pos);
  for (let i = 0; i < 90; i++) chase.step(1 / 60, pos, [{ y: 0 }], 1, true, (deg * Math.PI) / 180);
  expect(chase.hp).toBe(hp);
  chase.dispose();
});
it('pressures a stall but protects a respawning animal', () => {
  const chase = createChase(new Scene()),
    pos = new Vector3();
  chase.reset(pos);
  chase.protect();
  for (let i = 0; i < 120; i++) chase.step(1 / 60, pos, [{ y: 0 }], 1, true, Math.PI);
  expect(chase.hp).toBe(100);
  for (let i = 0; i < 70; i++) chase.step(1 / 60, pos, [{ y: 0 }], 1, false, 0);
  expect(chase.hp).toBe(85);
  chase.dispose();
});
