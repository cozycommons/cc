import * as T from 'three';

export function trail(scene, keep) {
  const count = 90;
  const vertices = new Float32Array(count * 3);
  const positions = new T.BufferAttribute(vertices, 3);
  const g = keep(new T.BufferGeometry());
  g.setAttribute('position', positions);
  const mat = keep(
    new T.PointsMaterial({
      color: 0xffdfab,
      size: 0.117,
      opacity: 0.56,
      transparent: true,
      depthWrite: false,
    }),
  );
  const plume = new T.Points(g, mat);
  plume.frustumCulled = false;
  scene.add(plume);
  const velocity = Array.from({ length: count }, () => new T.Vector3());
  const life = new Float32Array(count);
  let cursor = 0;
  return (dt, pos, angle, speed, terrain) => {
    mat.color.setHex([0xded797, 0xffaa69, 0xf4fcff][terrain]);
    const dx = Math.sin(angle),
      dz = Math.cos(angle);
    for (let i = 0; i < speed * dt * 18; i++) {
      const j = cursor++ % count;
      const side = (Math.random() < 0.5 ? -1 : 1) * (0.34 + Math.random() * 0.32);
      positions.setXYZ(j, pos.x + dx * 0.82 + side * dz, pos.y + 0.1, pos.z + dz * 0.82 - side * dx);
      const push = speed * (0.15 + 0.23 * Math.random());
      velocity[j].set(dx * push + side * dz * 3, 1 + Math.random() * 2.7, dz * push - side * dx * 3);
      life[j] = 0.19 + Math.random() * 0.39;
    }
    plume.visible = false;
    for (let i = 0; i < count; i++) {
      if ((life[i] -= dt) <= 0) {
        vertices[3 * i + 1] = -200;
        continue;
      }
      plume.visible = true;
      const v = velocity[i];
      v.y -= dt * 6;
      vertices[3 * i] += dt * v.x;
      vertices[3 * i + 1] += dt * v.y;
      vertices[3 * i + 2] += dt * v.z;
    }
    positions.needsUpdate = true;
  };
}
