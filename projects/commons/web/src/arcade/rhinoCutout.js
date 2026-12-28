import * as T from 'three';

// The opening is cut through the panel, so both road and animal remain visible through it.
export function cutout(world, z) {
  const resources = [];
  const keep = (item) => {
    resources.push(item);
    return item;
  };
  const model = new T.Group();
  model.position.z = z;
  world.add(model);
  const face = new T.Shape();
  face.moveTo(-13, 3.14);
  face.lineTo(-13, 9.13);
  face.lineTo(13, 9.13);
  face.lineTo(13, 3.14);
  face.closePath();

  // Trace one side from the crown to the hoof and reflect it across the lane.
  const side = new T.Path();
  side.moveTo(0, 3.99);
  side.lineTo(0.09, 3.99);
  side.lineTo(0.105, 4.155);
  side.bezierCurveTo(-0.01, 4.32, 0.265, 4.45, 0.293, 4.228);
  side.lineTo(0.25, 4.152);
  side.lineTo(0.245, 3.975);
  side.bezierCurveTo(0.439, 4.115, 0.635, 4.157, 0.842, 4.118);
  side.bezierCurveTo(0.798, 3.825, 0.612, 3.719, 0.421, 3.708);
  side.quadraticCurveTo(0.414, 3.413, 0.302, 3.309);
  side.bezierCurveTo(0.28, 2.895, 0.356, 2.568, 0.423, 2.194);
  side.bezierCurveTo(0.713, 1.985, 0.794, 1.459, 0.651, 1.113);
  side.lineTo(0.563, 0.315);
  side.lineTo(0.599, 0.133);
  side.lineTo(0.558, 0);
  side.lineTo(0.089, 0);
  side.lineTo(0.071, 0.149);
  side.lineTo(0.119, 0.291);
  side.lineTo(0.102, 0.84);
  side.quadraticCurveTo(0.046, 0.809, 0, 0.811);
  const half = side.getPoints(8);
  const contour = half.concat(
    half
      .slice(1, -1)
      .reverse()
      .map((v) => new T.Vector2(-v.x, v.y)),
  );
  for (const v of contour) v.y += 3.35;
  const hole = new T.Path(contour);
  hole.closePath();
  face.holes.push(hole);
  const material = keep(new T.MeshBasicMaterial({ color: 0xffffff, side: T.DoubleSide }));
  const panel = new T.Mesh(keep(new T.ShapeGeometry(face)), material);
  model.add(panel);
  // A single small repeating sign texture avoids dozens of separate trim draws.
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, '#3d4450');
  grad.addColorStop(0.56, '#182028');
  grad.addColorStop(1, '#0a111b');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 2048, 512);
  for (const y of [8, 447]) {
    ctx.fillStyle = '#ffc124';
    ctx.fillRect(0, y, 2048, 57);
    ctx.fillStyle = '#161918';
    for (let i = -1; i < 24; i++) {
      const x = i * 94;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + 47, y);
      ctx.lineTo(x + 89, y + 57);
      ctx.lineTo(x + 42, y + 57);
      ctx.fill();
    }
  }
  for (const s of [-1, 1]) {
    ctx.save();
    ctx.translate(1024, 0);
    ctx.scale(s, 1);
    ctx.fillStyle = '#ffbd21';
    ctx.beginPath();
    ctx.moveTo(300, 70);
    ctx.lineTo(1016, 70);
    ctx.lineTo(1016, 439);
    ctx.lineTo(300, 439);
    ctx.lineTo(165, 255);
    ctx.fill();
    for (let i = 0; i < 4; i++) {
      const x = 333 + i * 175;
      ctx.beginPath();
      ctx.lineWidth = 84;
      ctx.strokeStyle = '#171d25';
      ctx.lineJoin = 'miter';
      ctx.moveTo(x + 100, 72);
      ctx.lineTo(x - 33, 255);
      ctx.lineTo(x + 100, 439);
      ctx.stroke();
    }
    for (const x of [27, 142, 257, 372, 487]) {
      ctx.beginPath();
      ctx.fillStyle = '#ffedbe';
      ctx.arc(995, 15 + x * 0.95, 5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  // Lane-control arrow directly above the horns.
  ctx.fillStyle = '#55ff94';
  ctx.shadowColor = '#30ff96';
  ctx.shadowBlur = 12;
  ctx.beginPath();
  for (const [x, y] of [
    [-19, 17],
    [19, 17],
    [19, 51],
    [57, 51],
    [0, 107],
    [-57, 51],
    [-19, 51],
  ])
    ctx.lineTo(1024 + x, y);
  ctx.closePath();
  ctx.fill();
  const map = keep(new T.CanvasTexture(canvas));
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  material.map = map;
  const uv = panel.geometry.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, (uv.getX(i) + 13) / 26, (uv.getY(i) - 3.14) / 5.99);
  const curve = new T.CatmullRomCurve3(
    contour.map((v) => new T.Vector3(v.x, v.y, 0.036)),
    true,
  );
  for (const r of [0.095, 0.032]) {
    const pipe = keep(new T.TubeGeometry(curve, 260, r, 6, true));
    const edge = keep(
      new T.MeshBasicMaterial({
        color: r > 0.04 ? 0x35ff97 : 0xc5ffcb,
        transparent: r > 0.04,
        opacity: r > 0.04 ? 0.28 : 1,
        depthWrite: false,
        blending: T.AdditiveBlending,
      }),
    );
    model.add(new T.Mesh(pipe, edge));
  }
  const steel = keep(new T.MeshLambertMaterial({ color: 0x485463 }));
  const beam = keep(new T.BoxGeometry());
  for (const s of [-1, 1]) {
    const post = new T.Mesh(beam, steel);
    post.scale.set(0.49, 9.34, 0.55);
    post.position.set(s * 13.22, 4.67, 0);
    model.add(post);
  }
  const lintel = new T.Mesh(beam, steel);
  lintel.scale.set(26.89, 0.27, 0.61);
  lintel.position.set(0, 9.24, 0);
  model.add(lintel);
  return {
    model,
    dispose() {
      model.removeFromParent();
      for (const item of resources) item.dispose();
    },
  };
}
