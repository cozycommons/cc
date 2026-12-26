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
