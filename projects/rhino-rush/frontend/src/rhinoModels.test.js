import { readFileSync } from 'node:fs';
import * as T from 'three';
import { describe, expect, it } from 'vitest';
import { unpackPositions } from './rhinoModels.js';

function readGlb(name) {
  const bytes = readFileSync(new URL(`./rhino${name}.glb`, import.meta.url));
  return { bytes, json: JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12))) };
}

// The page CSP blocks WebAssembly, so a file that needs a decoder would only show the fallback shape.
describe.each([['Bram', 900], ['Dragon', 900], ['Kito', 1100], ['Lyra', 3300]])('rhino%s.glb', (name, kilobytes) => {
  const { bytes, json } = readGlb(name);
  it('is a complete binary glTF 2 file within its size budget', () => {
    expect(bytes.toString('latin1', 0, 4)).toBe('glTF');
    expect(bytes.readUInt32LE(4)).toBe(2);
    expect(bytes.readUInt32LE(8)).toBe(bytes.length);
    expect(bytes.length).toBeLessThan(kilobytes * 1000);
  });
  it('needs no decoder', () => {
    for (const extension of json.extensionsRequired) expect(['EXT_texture_webp', 'KHR_mesh_quantization']).toContain(extension);
  });
});

it('keeps the clips, head bone and credit that Lyra needs', () => {
  const { json } = readGlb('Lyra');
  expect(json.animations.map(({ name }) => name).sort()).toEqual(['Gallop', 'Idle', 'Trot']);
  expect(json.nodes.some(({ name }) => name === 'Head')).toBe(true);
  expect(json.asset.copyright).toContain('CC BY 4.0');
});

it('restores packed positions to model units for the rigs', () => {
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.BufferAttribute(new Int16Array([32767, 0, -32767, 0, 32767, 0]), 3, true));
  const mesh = new T.Mesh(geometry);
  mesh.scale.setScalar(2);
  mesh.position.set(0, 1, 0);
  unpackPositions(new T.Group().add(mesh));
  expect([...geometry.attributes.position.array]).toEqual([2, 1, -2, 0, 3, 0]);
  expect(geometry.boundingBox.max.toArray()).toEqual([2, 3, 0]);
  expect(mesh.scale.toArray()).toEqual([1, 1, 1]);
  expect(mesh.position.toArray()).toEqual([0, 0, 0]);
});
