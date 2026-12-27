import * as T from 'three';

const palettes = {
  trail: {
    sky: 0x418ed5, horizon: 0xffefca, fog: 0xc7e2eb,
    key: 0xffe3ad, strength: 3.05, offset: [-8, 13, -6],
    fill: 0xd6ebff, ground: 0xffd5ac, bounce: 1.6,
  },
  canyon: {
    sky: 0x738fcc, horizon: 0xffcf8f, fog: 0xf3c297,
    key: 0xffce91, strength: 3.1, offset: [10, 11, -7],
    fill: 0xfff3e6, ground: 0xf1aa83, bounce: 1.65,
  },
  snow: {
    sky: 0x577abd, horizon: 0xffdee7, fog: 0xcadcf3,
    key: 0xffe3cf, strength: 2.4, offset: [9, 10, -10],
    fill: 0xb9daff, ground: 0xd3e7ff, bounce: 1.72,
  },
  rush: {
    sky: 0x695495, horizon: 0xffb469, fog: 0xf5ae88,
    key: 0xffb16d, strength: 3.6, offset: [-12, 8, -9],
    fill: 0xffe3d0, ground: 0xb59bc6, bounce: 1.85,
  },
  manor: {
    sky: 0x11122e, horizon: 0x473461, fog: 0x261736,
    key: 0xb1d2ff, strength: 2.05, offset: [-8, 14, -9],
    fill: 0xa5b8ff, ground: 0xda9178, bounce: 1.05,
  },
  flight: {
    sky: 0x273582, horizon: 0xbb94de, fog: 0x554681,
    key: 0x9fefff, strength: 2.65, offset: [9, 12, -8],
    fill: 0xc1e6ff, ground: 0xc28aff, bounce: 1.45,
  },
};

export function lighting(scene, sun, bounce, sky) {
  const offset = new T.Vector3();
  const right = new T.Vector3();
  const up = new T.Vector3();
  const color = new T.Color();
  const horizon = new T.Color();
  const zenith = new T.Color();
  const positions = sky.attributes.position;
  const colors = new T.BufferAttribute(new Float32Array(positions.count * 3), 3);
  sky.setAttribute('color', colors);

  function light(name) {
    const p = palettes[name];
    scene.fog.color.setHex(p.fog);
    scene.background.setHex(p.sky);
    sun.color.setHex(p.key);
    sun.intensity = p.strength;
    bounce.color.setHex(p.fill);
    bounce.groundColor.setHex(p.ground);
    bounce.intensity = p.bounce;
    offset.fromArray(p.offset);
    right.crossVectors(sun.up, offset).normalize();
    up.crossVectors(offset, right).normalize();
    horizon.setHex(p.horizon);
    zenith.setHex(p.sky);
    const direction = new T.Vector3();
    const glow = new T.Color(p.key);
    const axis = offset.clone().normalize();
    for (let i = 0; i < positions.count; i++) {
      direction.fromBufferAttribute(positions, i).normalize();
      const elevation = T.MathUtils.clamp(direction.y * 1.5, 0, 1);
      color.copy(horizon).lerp(zenith, Math.sqrt(elevation));
      color.lerp(glow, 0.85 * Math.max(0, direction.dot(axis)) ** 16);
      colors.setXYZ(i, color.r, color.g, color.b);
    }
    colors.needsUpdate = true;
  }

  function track(position) {
    const target = sun.target.position.copy(position);
    const step = (sun.shadow.camera.right - sun.shadow.camera.left) / sun.shadow.mapSize.x;
    const x = target.dot(right);
    const y = target.dot(up);
    target.addScaledVector(right, Math.round(x / step) * step - x);
    target.addScaledVector(up, Math.round(y / step) * step - y);
    sun.position.copy(target).add(offset);
  }
  return { light, track };
}

export function reflections() {
  const data = new Uint8Array(128 * 64 * 4);
  const white = new T.Color(0xffffff);
  const low = new T.Color(0x443545);
  const high = new T.Color(0x8fb8f0);
  const edge = new T.Color(0xffebc7);
  const color = new T.Color();
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 128; x++) {
      const height = (y - 32) / 32;
      color.copy(low).lerp(high, T.MathUtils.smoothstep(height, -0.3, 0.35));
      color.lerp(edge, Math.exp(-45 * height * height));
      color.lerp(white, Math.exp(-(((x - 36) / 10) ** 2 + ((y - 46) / 5) ** 2)));
      const i = 4 * (y * 128 + x);
      data[i] = color.r * 255;
      data[i + 1] = color.g * 255;
      data[i + 2] = color.b * 255;
      data[i + 3] = 255;
    }
  }
  const map = new T.DataTexture(data, 128, 64);
  map.mapping = T.EquirectangularReflectionMapping;
  map.needsUpdate = true;
  return map;
}
