import * as T from 'three';

const { random, sin, cos } = Math;
function surface(ice) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (ice) {
    const gradient = ctx.createLinearGradient(0, 0, 270, 512);
    gradient.addColorStop(0, '#e6fdff');
    gradient.addColorStop(0.45, '#54bbd9');
    gradient.addColorStop(0.78, '#3394bb');
    gradient.addColorStop(1, '#b3edff');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 30; i++) {
      let x = random() * 512,
        y = i % 2 ? 0 : 512;
      ctx.beginPath();
      ctx.moveTo(x, y);
      const dx = random() * 64 - 32;
      for (let j = 0; j < 3 + random() * 12; j++) {
        x += dx + random() * 40 - 20;
        y += (i % 2 ? 1 : -1) * random() * 55;
        ctx.lineTo(x, y);
      }
      ctx.strokeStyle = '#e6ffff99';
      ctx.lineWidth = random() * 3;
      ctx.stroke();
    }
    for (let i = 0; i < 4800; i++) {
      const x = random() * 512,
        y = random() * 512;
      const size = random() ** 3 * 4;
      ctx.fillStyle = '#f3ffff6b';
      ctx.fillRect(x, y, size, size);
    }
    ctx.shadowBlur = 48;
    ctx.shadowColor = 'white';
    ctx.strokeStyle = '#eeffffdd';
    ctx.lineWidth = 14;
    ctx.strokeRect(0, 0, 512, 512);
  } else {
    ctx.fillStyle = '#b1a18d';
    ctx.fillRect(0, 0, 512, 512);
    for (let y = 0; y < 4; y++)
      for (let x = -1; x < 2; x++) {
        const left = x * 256 + (y % 2) * 128;
        ctx.fillStyle = '#674639';
        ctx.fillRect(left + 4, y * 128 + 4, 249, 122);
        ctx.fillStyle = `hsl(${10 + random() * 12} 48% ${38 + random() * 15}%)`;
        ctx.fillRect(left + 6, y * 128 + 9, 245, 114);
        ctx.fillStyle = '#ffcf9c77';
        ctx.fillRect(left + 6, y * 128 + 118, 244, 4);
      }
  }
  for (let i = 0; i < 29000; i++) {
    ctx.fillStyle = random() > 0.5 ? '#fff3' : '#2415091f';
    const size = random() ** 5 * 9;
    ctx.fillRect(random() * 512, random() * 512, size + 1, size * 0.64 + 1);
  }
  const texture = new T.CanvasTexture(canvas);
  texture.colorSpace = T.SRGBColorSpace;
  return texture;
}

export function createEffects(scene, mouth, tip, environment) {
  const masonry = surface(false),
    frost = surface(true);
  const brick = new T.MeshStandardMaterial({
    map: masonry,
    bumpMap: masonry,
    bumpScale: 0.095,
    roughness: 0.94,
  });
  const ice = new T.MeshStandardMaterial({
    map: frost,
    bumpMap: frost,
    bumpScale: 0.032,
    roughness: 0.22,
    envMap: environment,
    envMapIntensity: 0.58,
    metalness: 0.08,
    transparent: true,
    opacity: 0.85,
  });
  const light = new T.PointLight(0xff7022, 0, 6);
  scene.add(light);
  const count = matchMedia('(pointer:coarse)').matches ? 82 : 135;
  const seeds = new Float32Array(count * 3);
  for (let i = 0; i < seeds.length; i++) seeds[i] = random();
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.BufferAttribute(seeds, 3));
  const material = new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { magic: { value: 0 }, clock: { value: 0 }, lengthScale: { value: 0 }, pixels: { value: 600 } },
    vertexShader: `
      uniform float clock,lengthScale,pixels;
      varying float age,seed,spark;
      void main(){
        age=fract(position.x+clock*(1.4+position.z*.58));
        seed=position.z;
        spark=step(.79,seed);
        float a=position.y*6.28318+age*4.;
        float r=(.06+age*age*1.05)*(.24+seed);
        vec3 p=vec3(cos(a)*r, sin(a)*r+age*age*(1.8+spark),-age*6.);
        p.x+=.17*age*sin(17.*age-clock*6.);
        vec4 mv=modelViewMatrix*vec4(p*lengthScale,1.);
        gl_Position=projectionMatrix*mv;
        gl_PointSize=max(1.,pixels*lengthScale*mix(.24+age*1.15,.052,spark)/max(1.,-mv.z));
      }`,
    fragmentShader: `
      uniform float magic;
      varying float age,seed,spark;
      void main(){
        vec2 uv=gl_PointCoord*2.-1.;
        float d=length(uv);
        d+=.09*sin(uv.x*7.+seed*30.)*sin(uv.y*9.+age*10.);
        float heat=clamp(age*.89+d*.48+seed*.09,0.,1.);
        vec3 c=mix(vec3(1.,1.,.88),vec3(1.,.75,.08),smoothstep(.08,.53,heat));
        c=mix(c,vec3(1.,.19,.008),smoothstep(.46,.8,heat));
        c=mix(c,vec3(.29,.24,.22),smoothstep(.59,.84,age));
        c=mix(c,vec3(1.,.91,.43),spark);
        float alpha=(1.-smoothstep(.18,1.,d))*(1.-smoothstep(.54,1.,age))*.9;
        gl_FragColor=vec4(mix(c,mix(vec3(.42,.13,1.),vec3(.56,1.,1.),1.-heat),magic),alpha);
      }`,
  });
  const flame = new T.Points(geometry, material);
  flame.frustumCulled = false;
  scene.add(flame);
  const barrier = new T.MeshStandardMaterial({
    map: frost,
    color: 0xbb77ff,
    emissive: 0x7510d5,
    transparent: true,
    opacity: 0.78,
  });
  let extent = 0;
  return {
    barrier,
    brick,
    ice,
    animate(dt, time, active, height, angle, magic) {
      extent = T.MathUtils.clamp(extent + dt * (active ? 7 : -4), 0, 1);
      flame.visible = extent > 0;
      light.intensity = extent * (15 + 3 * sin(time * 49) + 2 * sin(time * 78));
      if (!extent) return;
      (magic ? tip : mouth).getWorldPosition(flame.position);
      light.color.setHex(magic ? 0xb875ff : 0xff7022);
      material.uniforms.magic.value = magic ? 1 : 0;
      flame.rotation.x = magic ? -0.48 : 0;
      flame.rotation.y = angle;
      light.position.copy(flame.position);
      light.position.x -= sin(angle) * 1.3;
      light.position.z -= cos(angle) * 1.3;
      material.uniforms.clock.value = time;
      material.uniforms.pixels.value = height;
      material.uniforms.lengthScale.value = extent;
    },
    dispose() {
      for (const item of [barrier, masonry, frost, brick, ice, geometry, material]) item.dispose();
    },
  };
}

// One shared mesh per canopy, with tapering boughs and overlapping sprays of needles.
export function evergreen() {
  const points = [],
    colors = [];
  function triangle(a, b, c, color) {
    points.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) colors.push(color.r, color.g, color.b);
  }
  for (let i = 0; i < 94; i++) {
    const t = i / 94,
      angle = i * 2.39996;
    const y = 0.88 + t * 3.2;
    const radius = (1.24 - t) * (0.78 + 0.32 * random());
    const point = (r, side, h) => [
      r * cos(angle) - side * sin(angle),
      y + h,
      r * sin(angle) + side * cos(angle),
    ];
    const tip = point(radius, 0, 0.32 * t - 0.26);
    triangle(point(0, 0, 0.05), point(0, 0, -0.06), tip, new T.Color(0x573923));
    for (let j = 0; j < 28; j++) {
      const r = random() * radius;
      const spread = (1 - r / radius) * radius * 0.34;
      const side = (random() - 0.5) * spread * 1.8;
      const h = ((0.32 * t - 0.26) * r) / radius + random() * 0.12;
      const tint = new T.Color().setHSL(0.31 + random() * 0.066, 0.4, 0.12 + 0.13 * t + 0.1 * random());
      const out = side + (random() - 0.5) * 0.35;
      triangle(
        point(r, side - 0.082, h),
        point(r, side + 0.082, h),
        point(r + 0.21, out, h + 0.12 + random() * 0.24),
        tint,
      );
      triangle(point(r, side, h - 0.1), point(r, side, h + 0.1), point(r + 0.27, out, h + 0.14), tint);
    }
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(points, 3));
  g.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  g.computeVertexNormals();
  return g;
}
