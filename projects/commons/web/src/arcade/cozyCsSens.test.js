import { afterEach, expect, it } from 'vitest';
import { DEGREES_PER_COUNT, createCarry, createCsSens, readCs } from '../../../backend/arcade/game_web/cozy-cs-sens.mjs';

function storage() {
  const items = new Map();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
}
const open = (options = {}) => createCsSens({ game: 'mw2', sent: null, storage: storage(), ...options });

afterEach(() => window.history.replaceState(null, '', '/'));

it('starts at 1.0 and keeps the exact number the lobby sends', () => {
  expect(open().get()).toBe(1);
  expect(open({ sent: '0.4' }).get()).toBe(0.4);
  expect(open({ sent: '0.123456789' }).get()).toBe(0.123456789);
});

it.each([null, '', ' ', 'fast', '0', '0.049', '10.01', '-1', 'NaN', 'Infinity'])('changes nothing for %j', (sent) => {
  const shared = storage();
  open({ storage: shared }).set(0.7);
  expect(open({ storage: shared, sent }).get()).toBe(0.7);
  expect(open({ sent }).get()).toBe(1);
});

it('keeps a change made in the game until the lobby sends a different number', () => {
  const shared = storage();
  const visit = (sent) => open({ storage: shared, sent });
  expect(visit('0.4').set(0.55)).toBe(0.55);
  expect(visit('0.4').get()).toBe(0.55);
  expect(visit(null).get()).toBe(0.55);
  expect(visit('0.5').get()).toBe(0.5);
  expect(visit('0.4').get()).toBe(0.4);
});

it('holds a change from a game menu within the range and ignores one that is not a number', () => {
  const sens = open({ sent: '0.4' });
  expect(sens.set(undefined)).toBe(0.4);
  expect(sens.set('')).toBe(0.4);
  expect(sens.set('0.8')).toBe(0.8);
  expect(sens.set(0)).toBe(0.05);
  expect(sens.set(50)).toBe(10);
});

it('moves an old setting over once, and drops the old default', () => {
  const old = (value) => ({ value, usual: 1, scale: 5 });
  expect(open({ before: old(1) }).get()).toBe(1);
  expect(open({ before: old(undefined) }).get()).toBe(1);
  expect(open({ before: old(0.33) }).get()).toBeCloseTo(1.65);
  expect(open({ before: old(3) }).get()).toBe(10);
  expect(open({ before: old(0.33), sent: '0.4' }).get()).toBe(0.4);
  const shared = storage();
  open({ storage: shared, before: old(0.33) }).set(0.6);
  expect(open({ storage: shared, before: old(0.33) }).get()).toBe(0.6);
});

it('keeps each game apart, and works when the browser refuses storage', () => {
  const shared = storage();
  open({ storage: shared }).set(0.4);
  expect(open({ storage: shared, game: 'halo-ce' }).get()).toBe(1);
  const refuse = () => { throw new Error('no storage'); };
  for (const blocked of [null, { getItem: refuse, setItem: refuse }]) {
    const sens = open({ storage: blocked, sent: '0.4' });
    expect(sens.get()).toBe(0.4);
    expect(sens.set(0.6)).toBe(0.6);
    expect(sens.get()).toBe(0.6);
  }
});

it('reads the number from the address or the hash', () => {
  const visit = () => createCsSens({ game: 'bo1', storage: storage() }).get();
  window.history.replaceState(null, '', '/?play=1&cs_sens=0.4#profile=wp.tok');
  expect(visit()).toBe(0.4);
  window.history.replaceState(null, '', '/?play=1#profile=wp.tok&cs_sens=0.6');
  expect(visit()).toBe(0.6);
});

it('turns the same angle in one move and in a thousand small ones', () => {
  expect(1000 * readCs('0.4') * DEGREES_PER_COUNT).toBeCloseTo(8.8);
  const carry = createCarry();
  const scale = 0.4 / 5;
  let turned = 0;
  for (let i = 0; i < 1000; i += 1) turned += carry.move(-scale, scale)[0];
  expect(Math.abs(turned + 80)).toBeLessThanOrEqual(1);
  expect(carry.move(0, 0)).toEqual([0, 0].map((n) => expect.closeTo(n)));
  carry.reset();
  expect(carry.move(0.9, -0.9)).toEqual([0, 0]);
  expect(Object.is(carry.move(0, -0.05)[1], -0)).toBe(false);
  expect(carry.move(0.2, -0.2)).toEqual([1, -1]);
  // Non-finite deltas must not poison the fractional accumulator
  expect(carry.move(NaN, undefined)).toEqual([0, 0]);
  expect(carry.move(Infinity, -Infinity)).toEqual([0, 0]);
  expect(carry.move(2.5, -1.5)).toEqual([2, -1]);
});
