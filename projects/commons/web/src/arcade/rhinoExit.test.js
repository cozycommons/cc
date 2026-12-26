import { Vector3 } from 'three';
import { expect, it } from 'vitest';
import { exitPassage } from './rhinoExit';
import { habitats } from './rhinoZoo';

it('reserves stage eight for the maze', () => {
  expect(Object.keys(habitats).map(Number)).toEqual([6, 7, 9, 10]);
});
it.each([true, false])('requires entering from the front and allows retreat (cage %s)', (cage) => {
  const cross = exitPassage(cage);
  const origin = new Vector3(4, 2, -180);
  const at = (z, x = 0) => origin.clone().add(new Vector3(x, 0, z));
  const front = cage ? 3.6 : 0;
  expect(cross(at(-1), at(-1, 4), origin)).toBe(false);
  expect(cross(at(front - 0.1, 2.7), at(front + 0.1, 2.7), origin)).toBe(false);
  expect(cross(at(front - 0.1), at(front + 0.1), origin)).toBe(false);
  expect(cross(at(front + 0.1), at(front - 0.1), origin)).toBe(false);
  expect(cross(at(front - 0.1), at(front + 0.1), origin)).toBe(false);
  if (cage) expect(cross(at(1), at(1.2), origin)).toBe(false);
  expect(cross(at(-0.6), at(-0.4), origin)).toBe(true);
});
