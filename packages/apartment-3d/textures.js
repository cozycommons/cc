import { CanvasTexture, NoColorSpace, RepeatWrapping, SRGBColorSpace } from 'three';

const cache = new WeakMap();
const periods = { plank: 3.2, tile: 1.2, plaster: 0.65, stone: 1.4, weave: 0.36, rug: 0.65 };

export function worldUVs(geometry, surface, scale) {
  const { position, normal, uv } = geometry.attributes;
  const period = periods[surface];
  for (let i = 0; i < uv.count; i++) {
    const x = position.getX(i) * (scale?.x ?? 1);
    const y = position.getY(i) * (scale?.y ?? 1);
    const z = position.getZ(i) * (scale?.z ?? 1);
    const u = Math.abs(normal.getX(i)) > 0.5 ? z : x;
    const v = Math.abs(normal.getY(i)) > 0.5 ? -z : y;
    uv.setXY(i, u / period, v / period);
  }
  uv.needsUpdate = true;
  return geometry;
}

function layer(size) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  let ctx;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    return null;
  }
  if (!ctx?.createImageData || !ctx.putImageData) return null;
  return { canvas, ctx, image: ctx.createImageData(size, size) };
}

function paint(surface, size, color, relief) {
  let seed = 3721;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const boards = Array.from({ length: 32 }, () => random() * 30);
  const tau = 2 * Math.PI;
  for (let y = 0; y < size; y++) {
    const row = y >> 5;
    const offset = (row * 103) % 256;
    for (let x = 0; x < size; x++) {
      const grain = random() - 0.5;
      const u = tau * x / size, v = tau * y / size;
      let value = 246 + 14 * grain;
      let height = 140 + grain * 60;
      let roughness = 238 + 20 * grain;
      if (surface === 'plank') {
        const along = (x + offset) % size;
        const joint = Math.min(y % 32, along % 256);
        const wave = y + 2 * Math.sin(u * 2 + row) + Math.sin(u * 5 + v);
        const line = Math.sin(wave * 2.2 + Math.sin(wave * 0.7) * 3);
        value = 224 + boards[row * 2 + (along >> 8)] + line * 6 + grain * 14;
        if (!joint) value -= 52;
        else if (joint === 1) value += 8;
        height = joint ? 166 + line * 18 + grain * 20 : 42;
        roughness = joint ? 204 - line * 24 + grain * 25 : 250;
      } else if (surface === 'stone' || surface === 'tile') {
        const vein = Math.sin(3 * u + 5 * v + 1.6 * Math.sin(4 * v + u) + 0.2 * Math.cos(19 * u));
        const grout = surface === 'tile' && (x % 128 === 0 || y % 128 === 0);
        value = grout ? 156 : 240 + grain * 12 + 5 * vein - 13 * vein ** 18;
        height = grout ? 42 : 170 + grain * 14;
        roughness = grout ? 255 : 220 + grain * 25;
      } else if (surface === 'weave' || surface === 'rug') {
        const thread = Math.sin(x * tau / 4) * Math.cos(y * tau / 4);
        const stripe = surface === 'rug' ? 12 * Math.sin(v * 8) + 7 * Math.cos(u * 16) : 0;
        value = 226 + 20 * thread + grain * 35 + stripe;
        height = 130 + 68 * thread + grain * 50;
      }
      const i = (y * size + x) * 4;
      color[i] = color[i + 1] = color[i + 2] = value;
      relief[i] = height;
      relief[i + 1] = roughness;
      color[i + 3] = relief[i + 3] = 255;
    }
  }
}

function generate(resources, surface) {
  if (typeof CanvasRenderingContext2D === 'undefined') return {};
  const size = surface === 'plank' ? 512 : 256;
  const color = layer(size), relief = layer(size);
  if (!color || !relief) return {};
  paint(surface, size, color.image.data, relief.image.data);
  function upload({ canvas, ctx, image }, colorSpace) {
    ctx.putImageData(image, 0, 0);
    const map = resources.own(resources, new CanvasTexture(canvas));
    map.colorSpace = colorSpace;
    map.wrapS = map.wrapT = RepeatWrapping;
    map.anisotropy = 4;
    return map;
  }
  const bumpMap = upload(relief, NoColorSpace);
  return { map: upload(color, SRGBColorSpace), bumpMap, roughnessMap: bumpMap };
}

export function surfaceMaps(resources, surface) {
  if (!cache.has(resources)) cache.set(resources, new Map());
  const maps = cache.get(resources);
  if (!maps.has(surface)) maps.set(surface, generate(resources, surface));
  return maps.get(surface);
}
