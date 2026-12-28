import * as T from 'three';
import { finalLantern } from './rhinoStory';

export function exitPassage(cage) {
  let inside = false;
  return (pos, before, origin) => {
    const z = pos.z - origin.z,
      front = cage ? 3.6 : 0;
    const dx = pos.x - origin.x;
    if (z > front) {
      inside = false;
      return false;
    }
    if (pos.y < origin.y - 0.01) return false;
    if (!inside) {
      if (before.z < origin.z + front || Math.abs(dx) > 1.96) {
        if (before.z >= origin.z + front) pos.z = origin.z + front + 0.01;
        else pos.x = origin.x + Math.sign(before.x - origin.x || 1) * 3.6;
        return false;
      }
      inside = true;
    }
    pos.x = origin.x + T.MathUtils.clamp(dx, -1.96, 1.96);
    pos.z = Math.max(pos.z, origin.z - 1.2);
    return z <= (cage ? 0.18 : -0.52) && pos.y <= origin.y + 0.06;
  };
}

export function destination(world, shape, pad, cage) {
  const frame = new T.Group();
  frame.position.set(pad.x, pad.y, pad.z - (cage ? 6.5 : 3.2));
  world.add(frame);
  const extra = cage ? 11 : 4;
  const near = pad.z + pad.d / 2;
  shape(
    world,
    'round',
    0x655040,
    pad.x,
    pad.y - 1.31,
    pad.z - pad.d / 2 - extra / 2,
    Math.max(pad.w, 7),
    2.56,
    extra + 0.08,
  );
  pad.d += extra;
  pad.z = near - pad.d / 2;
  const part = (...args) => shape(frame, ...args);
  const cross = exitPassage(cage);
  if (cage) {
    const bars = finalLantern(frame, shape);
    for (const { mesh, y } of bars) mesh.position.y = y + 4;
    return { frame, bars, cross, animate() {}, dispose() {} };
  }
  for (const s of [-1, 1]) {
    for (let i = 0; i < 7; i++)
      part('round', i % 2 ? 0x50646a : 0x394952, s * 2.8, 0.4 + i * 0.8, 0, 0.8, 0.79, 1.04);
    for (const y of [0.37, 5.35]) part('round', 0xc69456, s * 2.8, y, 0, 1.16, 0.32, 1.38);
    part('box', 0x164349, s * 2.37, 2.8, 0, 0.09, 5.6, 0.26);
    part('ball', 0x99fff3, s * 2.78, 3.1, 0.63, 0.44, 0.72, 0.33);
    part('round', 0x594135, s * 1.39, 0.055, 0.62, 2.8, 0.11, 2.4);
  }
  part('round', 0x30434d, 0, 5.96, 0, 7.04, 0.72, 1.47);
  part('round', 0xb07f41, 0, 6.38, 0, 7.33, 0.19, 1.64);
  part('box', 0x8cf9ee, 0, 5.96, 0.78, 0.65, 0.65, 0.15).rotation.z = Math.PI / 4;
  const veil = part('box', 0x83ffff, 0, 2.8, 0, 4.8, 5.6, 0.06);
  const glow = new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { t: { value: 0 } },
    vertexShader:
      'varying vec2 v; void main(){v=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader: `uniform float t;varying vec2 v;
      void main(){
        vec2 p=abs(v-.5)*2.;
        float wave=sin(v.x*24.+sin(9.*v.y-t*2.)+t);
        float edge=pow(max(p.x,p.y),4.);
        float n=.5+.5*sin(30.*v.y+wave-4.*t);
        gl_FragColor=vec4(mix(vec3(.05,.49,.69),vec3(.68,1.,.92),edge+.23*n),.27+.19*n+.54*edge);
      }`,
  });
  veil.material = glow;
  veil.castShadow = false;
  const sparks = Array.from({ length: 26 }, (_, i) =>
    part('ball', 0xc3fff2, 2.28 * Math.sin(31 * i), 0, 0.21, 0.05, 0.14, 0.05),
  );
  return {
    frame,
    cross,
    animate(t) {
      glow.uniforms.t.value = t;
      sparks.forEach((m, i) => (m.position.y = (i * 0.73 + t * (0.65 + (i % 3) * 0.34)) % 5.6));
    },
    dispose() {
      glow.dispose();
    },
  };
}
