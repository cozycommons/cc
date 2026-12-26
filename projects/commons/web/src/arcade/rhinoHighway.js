import * as T from 'three';

// Static city blocks share their geometry and are culled in short stretches.
export function highway(world, _shape) {
  const district = new T.Group();
  world.add(district);
  const resources = [];
  const keep = (v) => {
    resources.push(v);
    return v;
  };
  let seed = 2392327;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const unit = keep(new T.BoxGeometry());
  const concrete = keep(new T.MeshLambertMaterial());
  const light = keep(new T.MeshBasicMaterial());
  // Tiny tileable aggregate, with darker worn strips along the wheel tracks.
  const pixels = new Uint8Array(256 * 128 * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const x = ((i / 4) % 256) / 8 - 16;
    const track = Math.abs(x - Math.round(x / 5) * 5);
    const c = 151 + random() * 53 - 24 * Math.exp(-8 * (track - 1.02) ** 2);
    pixels.set([c, c + 3, c + 7, 255], i);
  }
  const grain = keep(new T.DataTexture(pixels, 256, 128));
  grain.wrapT = grain.wrapS = T.RepeatWrapping;
  grain.generateMipmaps = true;
  grain.minFilter = T.LinearMipmapLinearFilter;
  grain.magFilter = T.LinearFilter;
  grain.repeat.set(1, 460 / 16);
  grain.needsUpdate = true;
  const pavement = keep(new T.MeshStandardMaterial({ color: 0x484e57, map: grain, roughness: 0.81 }));
  const road = new T.Mesh(unit, pavement);
  road.scale.set(32, 0.34, 460);
  road.position.set(0, -0.17, -170);
  road.receiveShadow = true;
  district.add(road);
  const batches = new Map();
  const transform = new T.Matrix4(),
    rotation = new T.Quaternion(),
    position = new T.Vector3(),
    scale = new T.Vector3();
  const tilt = new T.Euler();
  function box(color, x, y, z, w, h, d, mat = concrete, rz = 0, ry = 0) {
    if (!batches.has(mat)) batches.set(mat, []);
    rotation.setFromEuler(tilt.set(0, ry, rz));
    transform.compose(position.set(x, y, z), rotation, scale.set(w, h, d));
    batches.get(mat).push([transform.clone(), color]);
  }
  function flush() {
    for (const [mat, list] of batches) {
      const objects = keep(new T.InstancedMesh(unit, mat, list.length));
      list.forEach(([m, c], i) => {
        objects.setMatrixAt(i, m);
        objects.setColorAt(i, new T.Color(c));
      });
      objects.computeBoundingSphere();
      district.add(objects);
    }
    batches.clear();
  }
  // The glass grid is drawn per facade rather than per window.
  const towers = keep(new T.MeshLambertMaterial());
  towers.onBeforeCompile = (shader) => {
    shader.vertexShader =
      'varying vec3 facade;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nfacade=(instanceMatrix*vec4(position,1.)).xyz;',
      );
    shader.fragmentShader =
      'varying vec3 facade;\n' +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `
      #include <color_fragment>
      vec2 grid=vec2((facade.x+facade.z)*.64,facade.y*.37);
      vec2 pane=fract(grid);
      vec2 key=floor(grid);
      float lit=step(.86,fract(sin(dot(key,vec2(5.47,39.82)))*1971.34));
      float windowMask=step(.1,pane.x)*step(.2,pane.y)*step(pane.y,.83);
      vec3 glass=mix(vec3(.055,.11,.17),vec3(.44,.64,.73),clamp(facade.y/48.,0.,1.));
      diffuseColor.rgb=mix(diffuseColor.rgb,mix(glass,vec3(1.,.69,.31),lit),windowMask*.76);
      diffuseColor.rgb*=.56+.44*smoothstep(-4.,22.,facade.y);
    `,
      );
  };
  const colors = [0x9aabaf, 0x667f91, 0xb48b77, 0x819c9b, 0x556c81, 0xccc2b8];
  const lights = [];
  for (let section = 0; section < 10; section++) {
    const z = 37 - section * 46;
    for (const x of [-7.5, -2.5, 2.5, 7.5]) {
      for (let j = 0; j < 6; j++) box(0xe4e3d5, x, 0.011, z - 21 + (j * 46) / 6, 0.17, 0.02, 3.75);
    }
    for (const s of [-1, 1]) {
      // Broken-up concrete, reflective metal rails and a recessed shoulder.
      box(0xf5b338, s * 12.66, 0.014, z, 0.21, 0.018, 46);
      box(0xece2bf, s * 12.99, 0.013, z, 0.08, 0.016, 46);
      box(0x303943, s * 14.5, 0.004, z, 2.73, 0.008, 46);
      box(0x686c6d, s * 15.75, 0.27, z, 0.96, 0.86, 46);
      box(0xbdb8a7, s * 15.88, 0.98, z, 0.48, 0.78, 46);
      box(0x8798a3, s * 15.82, 1.83, z, 0.26, 0.25, 46);
      box(0x324653, s * 17, -2, z, 3, 3.5, 46);
      box(0x566556, s * 45, -7, z, 66, 1, 46);
      for (let j = 0; j < 10; j++) {
        const p = z - 20.7 + j * 4.6;
        box(0x495966, s * 15.87, 1.5, p, 0.21, 0.74, 0.21);
        box(0xffb748, s * 15.61, 1.08, p, 0.07, 0.15, 0.39, light);
        box(0x454a4b, s * 15.62, 0.97, p + 0.23, 0.07, 0.76, 0.047);
        box(0xe6e2c8, s * 12.27, 0.026, p, 0.12, 0.045, 0.24, light);
      }
      for (let j = 0; j < 2; j++) {
        const p = z + j * 23 - 11.5;
        box(0x394852, s * 16.58, 4, p, 0.23, 9, 0.23);
        box(0x485d6b, s * 15.08, 8.97, p, 3.42, 0.19, 0.19, concrete, -s * 0.34);
        box(0x283948, s * 12.93, 9.57, p, 1.73, 0.32, 0.69);
        box(0xffebb0, s * 12.93, 9.38, p, 1.52, 0.09, 0.53, light);
      }
      for (let row = 0; row < 2; row++) {
        for (let j = 0; j < 3; j++) {
          const p = z - 15.33 + j * 15.33 + (random() - 0.5) * 3;
          const x = s * (27 + row * 19 + random() * 4);
          const h = 9 + Math.pow(random(), 1.7) * 32 + row * 15;
          const w = 9 + random() * 6,
            d = 8 + random() * 5;
          const color = colors[Math.floor(random() * colors.length)];
          box(color, x, h / 2 - 4, p, w, h + 8, d, towers);
          box(0x3e505e, x, h + 0.28, p, w + 0.32, 0.56, d + 0.28);
          box(0x728491, x, h + 1, p, w * 0.48, 1.59, d * 0.48);
          if (random() < 0.36) {
            box(0x334851, x, h + 3.6, p, 0.15, 5, 0.15);
            lights.push([x, h + 6.2, p]);
          }
          if (random() < 0.43)
            box(color, x - s * w * 0.32, h * 0.29 - 3, p + 3, w * 0.77, h * 0.58 + 6, d * 0.56, towers);
        }
      }
    }
    if (section % 3 === 1) {
      const p = z + 4;
      box(0xa89f90, 0, 13, p, 60, 1.04, 7.4);
      for (const s of [-1, 1]) {
        box(0x374c5b, 0, 12.24, p + s * 3.19, 56, 0.83, 0.47);
        box(0xc1bdb0, 0, 14, p + s * 3.45, 58, 1.22, 0.39);
        box(0xb3aa9c, s * 19, 4, p, 2.26, 18, 5.3);
        box(0x877f73, s * 19, 10.8, p, 6.2, 1.95, 6.2);
      }
      for (let j = 0; j < 15; j++) box(0xffde86, -21 + j * 3, 12.38, p + 3.49, 1.24, 0.16, 0.13, light);
    }
    flush();
  }
  const beaconMat = keep(new T.MeshBasicMaterial({ color: 0xff4730 }));
  const beacons = keep(new T.InstancedMesh(unit, beaconMat, lights.length));
  lights.forEach(([x, y, z], i) =>
    beacons.setMatrixAt(i, transform.makeScale(0.38, 0.46, 0.38).setPosition(x, y, z)),
  );
  district.add(beacons);
  return {
    step(_dt, time) {
      beacons.visible = Math.sin(time * 3.7) > 0.05;
    },
    dispose() {
      district.removeFromParent();
      for (const entry of resources) entry.dispose();
    },
  };
}
