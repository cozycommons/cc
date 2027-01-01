// @vitest-environment node
import {describe, expect, it} from 'vitest';
import {applyPatch, crc32} from './romPatch.js';

const bytes = (...parts) => Uint8Array.from(parts.flatMap(part => typeof part === 'string' ? [...part].map(letter => letter.charCodeAt(0)) : part));
const little = value => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24];
function number(value) {
  const out = [];
  for (;;) {
    const low = value % 128;
    value = Math.floor(value / 128);
    if (value === 0) return [...out, low | 0x80];
    out.push(low);
    value -= 1;
  }
}
function sealed(from, to, ...parts) {
  const body = bytes(...parts, little(crc32(from)), little(crc32(to)));
  return bytes([...body], little(crc32(body)));
}
const text = made => String.fromCharCode(...made);
const old = bytes('hello world');

describe('game patches', () => {
  it('matches the published crc32 check value', () => expect(crc32(bytes('123456789'))).toBe(0xCBF43926));

  it('applies UPS, including a longer result', () => {
    const next = bytes('jello world!!');
    const patch = sealed(old, next, 'UPS1', number(11), number(13), number(0), [0x68 ^ 0x6A, 0], number(9), [0x21, 0x21, 0]);
    const {game, checked} = applyPatch(old, patch);
    expect([text(game), checked]).toEqual(['jello world!!', true]);
  });

  it('applies every kind of BPS step', () => {
    const next = bytes('hello hello ababab');
    const patch = sealed(old, next, 'BPS1', number(11), number(18), number(2), 'xx',
      number(5 * 4 + 0), number(4 * 4 + 2), number(0), number(1), ' ', number(1 * 4 + 1), 'ab', number(3 * 4 + 3), number(12 * 2));
    expect(text(applyPatch(old, patch).game)).toBe('hello hello ababab');
  });

  it('applies IPS writes, runs, growth and cuts, and says it cannot check them', () => {
    const patch = bytes('PATCH', [0, 0, 0, 0, 1], 'J', [0, 0, 11, 0, 0, 0, 3], '!', 'EOF');
    const {game, checked} = applyPatch(old, patch);
    expect([text(game), checked]).toEqual(['Jello world!!!', false]);
    expect(text(applyPatch(old, bytes('PATCHEOF', [0, 0, 5])).game)).toBe('hello');
  });

  it('refuses the wrong game, a damaged patch, a patched game and other files', () => {
    const next = bytes('jello world');
    const patch = sealed(old, next, 'UPS1', number(11), number(11), number(0), [2, 0]);
    expect(() => applyPatch(bytes('hello WORLD'), patch)).toThrow(/different game or version/);
    expect(() => applyPatch(bytes('hi'), patch)).toThrow(/different game or version/);
    expect(() => applyPatch(next, patch)).toThrow(/already patched/);
    expect(() => applyPatch(old, patch.map((value, index) => index === 7 ? value ^ 1 : value))).toThrow(/damaged/);
    expect(() => applyPatch(old, bytes('PK\x03\x04 a zip'))).toThrow(/Unzip/);
    expect(() => applyPatch(old, bytes('PATCH', [0, 0, 0, 0, 9], 'x'))).toThrow(/damaged/);
    const flood = Array.from({length: 2100}, () => [0, 0, 0, 0, 0, 255, 255, 1]).flat();
    expect(() => applyPatch(old, bytes('PATCH', flood, 'EOF'))).toThrow(/damaged/);
    expect(() => applyPatch(old, sealed(old, next, 'UPS1', number(11), number(2 ** 40)))).toThrow(/damaged/);
  });
});
