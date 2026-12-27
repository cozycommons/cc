import * as T from 'three';

// Reticulated Giraffe by Mint, CC0. https://mint.gg/free-3d-models/reticulated-giraffe
// All pivots below are in game space, feet on the ground, nose toward -Z.
export function rigKito(gltf) {
  const source = gltf.scene.getObjectByProperty('isMesh', true);
  const geometry = source.geometry;
  const model = new T.Group();
  const body = new T.SkinnedMesh(geometry, source.material);
  // The supplied coat is mostly plain along the spine. Extend the patch
  // pattern across the dorsal surface in bind space so it follows the gait.
  source.material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      'varying vec3 coatPosition;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\ncoatPosition = position;',
      );
    shader.fragmentShader =
      'varying vec3 coatPosition;\n' +
      shader.fragmentShader.replace(
        '#include <map_fragment>',
        `
      #include <map_fragment>
      vec3 p = coatPosition;
      float neck = smoothstep(2.27, 2.7, p.y);
      float edge = (1.0-smoothstep(.17,.36,abs(p.x))) * smoothstep(1.15,1.64,p.y) * (1.-smoothstep(3.45,3.72,p.y));
      edge *= max(smoothstep(.49,.91,p.z), max(neck,smoothstep(1.95,2.18,p.y)));
      if (edge > 0.) {
        vec2 uvCoat=vec2(p.x, p.z*.9-p.y*.94)*mix(4.7,6.4,neck);
        vec2 f=fract(uvCoat);
        vec2 nearPair=vec2(9.);
        for(int i=-1;i<=1;i++)for(int j=-1;j<=1;j++){
          vec2 d=vec2(float(i),float(j));
          vec2 id=floor(uvCoat)+d;
          vec2 jitter=fract(sin(vec2(dot(id,vec2(13.,83.)),dot(id,vec2(173.,37.))))*1481.3);
          vec2 delta=d+.22+.56*jitter-f;
          float r=dot(delta,delta);
          nearPair=vec2(min(nearPair.x,r),min(nearPair.y,max(nearPair.x,r)));
        }
        nearPair=sqrt(nearPair);
        float cream=1.-smoothstep(.022,.155,nearPair.y-nearPair.x);
        vec3 pigment=mix(diffuseColor.rgb*vec3(.61,.39,.32),vec3(.85,.6,.37),cream);
        diffuseColor.rgb=mix(diffuseColor.rgb,pigment,edge*.87);
      }
    `,
      );
  };
  body.castShadow = body.receiveShadow = true;
  model.add(body);
  const bones = [];
  function joint(parent, x, y, z) {
    const bone = new T.Bone();
    bone.position.set(x, y, z);
    parent.add(bone);
    const index = bones.length;
    bones.push(bone);
    return { bone, index };
  }
  const root = joint(body, 0, 0, 0);
  const neck = joint(root.bone, 0, 2.42, -0.38);
  const head = joint(neck.bone, 0, 1.29, -0.65);
  const tail = joint(root.bone, 0, 1.96, 0.91);
  const tuft = joint(tail.bone, 0, -0.56, 0.035);
  const legs = [];
  for (const front of [true, false]) {
    for (const side of [-1, 1]) {
      const hip = joint(root.bone, 0.2 * side, 1.68, front ? -0.45 : 0.55);
      const knee = joint(hip.bone, 0, -0.81, front ? 0.082 : 0.16);
      const ankle = joint(knee.bone, 0, -0.69, front ? -0.01 : 0.035);
      legs.push({ front, side, hip, knee, ankle });
    }
  }
  // Share rest vertices, normals, weights and the PBR material across all Kitos.
  // Only the skeleton and pose are per-instance.
  const ramp = T.MathUtils.smoothstep;
  if (!geometry.getAttribute('skinIndex')) {
    const scale = 4.3 / 1.90881419;
    geometry
      .rotateY(Math.PI)
      .scale(scale, scale, scale)
      .translate(0, 0.949326754 * scale, -0.38);
    const p = geometry.attributes.position;
    const indices = new Uint16Array(4 * p.count);
    const weights = new Float32Array(4 * p.count);
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i),
        y = p.getY(i),
        z = p.getZ(i);
      let chain,
        amount,
        bend,
        foot = 0;
      if (y > 2.1 && z < 0.15) {
        chain = [root, neck, head];
        amount = ramp(y - 0.26 * z, 2.32, 3.02);
        bend = ramp(y - 0.34 * z, 3.87, 4.15);
      } else if (z > 0.865 && Math.abs(x) < 0.1) {
        chain = [root, tail, tuft];
        amount = 1 - ramp(y, 1.76, 2.055);
        bend = 1 - ramp(y, 1.25, 1.54);
      } else {
        const leg = legs[(z < 0 ? 0 : 2) + (x > 0 ? 1 : 0)];
        chain = [root, leg.hip, leg.knee, leg.ankle];
        const flank = ramp(Math.abs(x), 0.015, 0.16) * ramp(Math.abs(z), 0.13, 0.39);
        amount = 1 - ramp(y, 1.29, 1.5 + 0.42 * flank);
        bend = 1 - ramp(y, 0.735, 1.025);
        foot = 1 - ramp(y, 0.12, 0.29);
      }
      const offset = i * 4;
      indices[offset + 1] = chain[1].index;
      indices[offset + 2] = chain[2].index;
      indices[offset + 3] = chain[3]?.index ?? 0;
      weights[offset] = 1 - amount;
      weights[offset + 1] = amount * (1 - bend);
      weights[offset + 2] = amount * bend * (1 - foot);
      weights[offset + 3] = amount * bend * foot;
    }
    geometry.setAttribute('skinIndex', new T.Uint16BufferAttribute(indices, 4));
    geometry.setAttribute('skinWeight', new T.Float32BufferAttribute(weights, 4));
    geometry.computeBoundingSphere();
  }
  body.bind(new T.Skeleton(bones));
  body.boundingSphere = geometry.boundingSphere.clone();
  body.boundingSphere.radius += 1.3;
  const { sin, cos, PI } = Math;
  let stride = 0,
    motion = 0,
    spit = 0;
  function animate(t, run = 0, tuck = 0, charge = 0, fire = false, dt = 1 / 60, fall = 0) {
    const relax = 1 - Math.exp(-18 * dt);
    motion += (run - motion) * relax;
    spit += ((fire ? 1 : 0) - spit) * relax;
    stride += dt * (7.7 + motion * 2.7 + charge * 2.4);
    const panic = ramp(fall, 0, 0.17);
    const air = Math.max(tuck, panic);
    const speed = motion * (1 - air);
    const bob = sin(2 * stride);
    root.bone.position.y = speed * (0.033 * bob - 0.022) + air * 0.045;
    neck.bone.rotation.set(
      -0.015 * sin(1.93 * t) - 0.045 * bob * speed - 0.105 * charge + 0.08 * air - 0.089 * spit,
      0.035 * sin(1.5 * t) * (1 - speed),
      0.022 * speed * sin(stride),
    );
    head.bone.rotation.set(
      0.026 * sin(t * 1.44) + 0.053 * speed * bob - 0.18 * spit + 0.13 * panic,
      0.082 * sin(t * 1.31) * (1 - speed),
      0.026 * cos(1.7 * t),
    );
    tail.bone.rotation.set(
      -0.12 - 0.36 * speed - 0.19 * air,
      0,
      0.21 * sin(3 * t) + 0.24 * speed * sin(stride),
    );
    tuft.bone.rotation.z = 0.25 * sin(3 * t - 0.78) + 0.21 * speed * sin(stride - 0.67);
    for (const { side, front, hip, knee, ankle } of legs) {
      // Lateral sequence, with a soft pastern and opposing fore-knee / hock bends.
      const a = stride + (side > 0 ? PI : 0) + (front ? 1.2 : 0);
      const swing = 0.326 * speed * sin(a);
      const lift = Math.max(0, cos(a));
      const flutter = sin(fall * 17 + (front ? 1.65 : 0) + side * 1.4);
      const fold = (front ? 1 : -1) * (0.79 * lift * speed + 0.98 * air + 0.37 * panic * flutter);
      hip.bone.rotation.x = swing - 0.48 * fold + 0.47 * panic * flutter;
      knee.bone.rotation.x = fold;
      ankle.bone.rotation.x = -swing - 0.5 * fold + lift * speed * 0.23;
      hip.bone.position.y =
        1.68 - root.bone.position.y - 0.075 * speed * sin(a) ** 2 + speed * lift * 0.099 + air * 0.095;
    }
  }
  return { model, animate };
}
