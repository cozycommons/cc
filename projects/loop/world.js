import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
const camera = new T.PerspectiveCamera(49, 9 / 16, .035, 100);
const cube = new T.BoxGeometry();
const sphere = new T.SphereGeometry(.5, 24, 14);
const { sin, cos, PI } = Math;
const textures = new Map();
let renderer, assets, loading, failed, active;

export function warm() {
  if (loading) return;
  loading = Promise.all(['rocket-male-crowd','rocket-female-crowd','taxi','street-lamp'].map(name =>
    loader.loadAsync('/world/' + name + '.glb'))).then(models => {
    assets = models;
    renderer = new T.WebGLRenderer({ antialias: true });
    renderer.setSize(486, 864, false);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = T.PCFSoftShadowMap;
  }).catch(() => { failed = true; });
}

function surface(name) {
  if (!textures.has(name)) {
    const t = new T.TextureLoader().load('/world/' + name + '.jpg');
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.repeat.set(4, 6);
    t.colorSpace = T.SRGBColorSpace;
    textures.set(name, t);
  }
  return textures.get(name);
}

function build(film) {
  const scene = new T.Scene();
  const { world, light, lead } = film;
  const sky = { day:0x99d9ff, night:0x17264c, dusk:0xffaa89, dawn:0xf6d0c3 }[light];
  scene.background = new T.Color(sky);
  scene.fog = new T.FogExp2(sky, .043);
  scene.add(new T.HemisphereLight(light === 'night' ? 0x9cc7ff : 0xfffaff, 0xa698ac, 1.9));
  const sun = new T.DirectionalLight(light === 'day' ? 0xfff8ec : 0xffd5aa, 2.5);
  sun.position.set(-4,8,5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024,1024);
  Object.assign(sun.shadow.camera, { left:-7, right:7, top:7, bottom:-7 });
  sun.shadow.normalBias = .015;
  scene.add(sun);
  const rim = new T.DirectionalLight(light === 'night' ? 0x668aff : 0xffbf85, 3);
  rim.position.set(1,2,-4);
  scene.add(rim);

  const materials = new Map();
  function shape(parent, color, x,y,z, w,h,d, geometry = cube, texture) {
    const key = color + ':' + texture;
    if (!materials.has(key)) materials.set(key, new T.MeshStandardMaterial({
      color, map: texture ? surface(texture) : null, roughness:.74
    }));
    const mesh = new T.Mesh(geometry, materials.get(key));
    mesh.scale.set(w,h,d);
    mesh.position.set(x,y,z);
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  const box = (...args) => shape(scene,...args);
  const indoor = ['lab','diner','office'].includes(world);
  const wood = indoor || world === 'court';
  if (world !== 'obby') {
    box(world === 'park' ? 0x82bc62 : 0xffffff,0,-.13,0,16,.26,23,cube,
      wood ? 'wood' : world === 'city' ? 'asphalt' : 'concrete');
  }
  for (let i = 0; i < 24; i++) {
    const angle = i * PI / 12;
    const h = 5 + (i * 7 % 15);
    const tower = box(i % 2 ? 0x525776 : 0x91837d, 21*sin(angle),h/2-4,21*cos(angle),5,h,5,cube,'brick');
    tower.rotation.y = angle;
    for (let j = 0; j < 4; j++) {
      box(j % 3 ? 0x84abca : 0xffcf85,18.45*sin(angle),h-5-j*1.3,18.45*cos(angle),4,.52,.08).rotation.y = angle;
    }
  }
  if (indoor) {
    box(0xe4d8cb,0,2,-7,15,5,.3,cube,'brick');
    for (const side of [-1,1]) for (let i=-2;i<=2;i++) {
      const z = i * 2.6;
      if (world === 'lab') {
        box(0x212b38,side*3,1.5,z,1,3,2.4);
        for (let j=0;j<8;j++) box(j%3 ? 0x00c4dc : 0xccff54,side*2.49,.3+j*.32,z,.04,.07,2);
      } else {
        box(0x63442c,side*3,.72,z,2,.12,1.45);
        box(0x373843,side*3,.35,z,.32,.7,.32);
        box(world === 'diner' ? 0x992823 : 0x222937,side*3,.6,z+.96,1.8,1.2,.4);
        if (world === 'office') box(0x264065,side*3,1.15,z,.12,.73,1.08);
      }
    }
  } else if (world === 'obby') {
    for (let i=-6;i<=6;i++) {
      box([0xff516b,0xffcc33,0x30d9cb][(i+6)%3],0,-.23,i*3,3,.46,2.65);
      for (const x of [-2,2]) box(0xfffcaf,x,.65,i*3,.2,1.3,.2);
    }
  } else if (world === 'court') {
    for (const side of [-1,1]) {
      box(0x2b6682,0,.012,side*7,5,.018,5);
      box(0xffffff,side*6,.014,0,.09,.02,19);
      box(0xffffff,0,.015,side*9.5,12,.02,.09);
      box(0x363744,0,1.7,side*9,.15,3.4,.15);
      box(0xffffff,0,3.36,side*8.88,2,1.3,.09);
      const hoop = new T.Mesh(new T.TorusGeometry(.31,.026,8,32), new T.MeshStandardMaterial({color:0xf94e12}));
      hoop.rotation.x = PI/2;
      hoop.position.set(0,3,side*8.51);
      scene.add(hoop);
    }
    box(0xffffff,0,.014,0,12,.02,.1);
  } else if (world === 'arena') {
    box(0x2647a1,0,-.02,0,10,.08,13);
    for (const x of [-5,5]) for (const z of [-6,6]) {
      box(0xf5edee,x,.85,z,.18,1.7,.18);
      for (const y of [.55,1,1.46]) {
        box(0xff384e,x,y,0,.04,.045,12);
        box(0xffffff,0,y,z,10,.045,.04);
      }
    }
  } else if (world === 'park') {
    box(0xe6cfa1,0,.001,0,3,.01,23,cube,'concrete');
    for (let i=0;i<16;i++) {
      const x = (i%2 ? 1 : -1) * (4+i%3);
      box(0x795437,x,1,i-8,.3,2,.3);
      box(i%3 ? 0x477634 : 0x648a46,x,3,i-8,3,4,3,sphere);
    }
  } else {
    for (const x of [-1,1]) {
      box(0xc1c1cd,x*7,.35,0,.3,.7,22,cube,'concrete');
      if (world === 'city') {
        const taxi = assets[2].scene.clone();
        taxi.position.set(x*3.9,0,-x*3);
        scene.add(taxi);
        const lamp = assets[3].scene.clone();
        lamp.position.set(x*5,0,0);
        scene.add(lamp);
        box(0xffffff,x*1.8,.01,0,.09,.01,22);
      }
    }
  }

  for (const [kind,color,x,y,z,w,h,d] of film.stage?.pieces || []) {
    box(color,x,y,z,w,h,d,kind === 'sphere' ? sphere : cube);
  }
  // Batch static skyline and scenery; leave close props separate for camera occlusion.
  const groups = new Map();
  const blockers = [];
  for (const obj of scene.children) {
    if (obj.geometry !== cube) continue;
    if (obj.position.y > 0 && Math.abs(obj.position.x) < 8 && Math.abs(obj.position.z) < 10) {
      blockers.push(obj);
      continue;
    }
    if (!groups.has(obj.material)) groups.set(obj.material,[]);
    groups.get(obj.material).push(obj);
  }
  const batches = [];
  for (const [material,objects] of groups) {
    if (objects.length < 3) continue;
    const batch = new T.InstancedMesh(cube,material,objects.length);
    objects.forEach((obj,i) => {
      obj.updateMatrix();
      batch.setMatrixAt(i,obj.matrix);
      scene.remove(obj);
    });
    batch.receiveShadow = true;
    scene.add(batch);
    batches.push(batch);
  }
  const sight = new T.Raycaster();

  const board = document.createElement('canvas');
  board.width = 768; board.height = 128;
  const ctx = board.getContext('2d');
  ctx.fillStyle = '#14203d'; ctx.fillRect(0,0,768,128);
  ctx.fillStyle = '#f1ffaf'; ctx.font = '68px Anton,sans-serif'; ctx.textAlign = 'center';
  ctx.fillText(film.sign.toUpperCase(),384,92,728);
  const sign = new T.CanvasTexture(board);
  sign.colorSpace = T.SRGBColorSpace;
  const banner = new T.Mesh(new T.PlaneGeometry(6,1), new T.MeshBasicMaterial({map:sign}));
  banner.position.set(0,world === 'court' ? 4.8 : 3,-6.8);
  scene.add(banner);

  function actor(female, voxel) {
    const root = new T.Group();
    scene.add(root);
    if (voxel) {
      const suit = /orange tracksuit/i.test(film.style) ? 0xff630a : null;
      shape(root,suit ?? 0x3374ff,0,1,0,.64,.66,.35);
      shape(root,0xffc545,0,1.56,0,.5,.49,.46);
      const legs = [];
      for (const x of [-1,1]) {
        shape(root,0x101012,x*.1,1.6,.235,.04,.06,.02);
        shape(root,suit ?? 0xffc545,x*.44,1,0,.21,.7,.3);
        const leg = new T.Group();
        root.add(leg);
        leg.position.set(x*.17,.66,0);
        shape(leg,suit ?? 0x203075,0,-.28,0,.29,.56,.3);
        shape(leg,0xffffff,0,-.59,.045,.31,.14,.39);
        legs.push(leg);
      }
      return { root, animate: (t, speed) => legs.forEach((leg,i) => leg.rotation.x = speed ? .7*sin(t*10+i*PI) : 0) };
    }
    const model = assets[female ? 1 : 0];
    const rig = clone(model.scene);
    rig.rotation.y = -PI/2;
    root.add(rig);
    rig.traverse(o => {
      if (o.isSkinnedMesh) { o.frustumCulled = false; o.castShadow = true; }
    });
    const mixer = new T.AnimationMixer(rig);
    const poses = ['Idle','Walk','Run'].map(name =>
      mixer.clipAction(T.AnimationClip.findByName(model.animations,name)).play());
    return { root, animate(t, speed) {
      poses.forEach((pose,i) => pose.setEffectiveWeight(i === speed ? 1 : 0));
      mixer.setTime(t);
    }};
  }
  const hero = actor(lead === 'woman',lead === 'block');
  const other = actor(lead !== 'woman',false);
  if (lead === 'runner') shape(hero.root,0xff4318,0,1.62,.01,.23,.06,.23,sphere);
  const objects = new Map();
  for (const [, , name] of film.shots) {
    if (name === 'none' || objects.has(name)) continue;
    const obj = new T.Group();
    objects.set(name,obj);
    scene.add(obj);
    const part = (...args) => shape(obj,...args);
    switch (name) {
      case 'ball': part(0xff6811,0,0,0,.29,.29,.29,sphere); break;
      case 'gas': for (let i=0;i<6;i++) part(0xa1b643,.3*sin(i),i*.095,.2*cos(i),.46,.4,.4,sphere); break;
      case 'burger': for (let i=0;i<3;i++) part(i===1?0x682309:0xe5a544,0,i*.05,0,.23,.09,.23,sphere); break;
      case 'trophy': part(0xffc314,0,.15,0,.27,.24,.27,sphere); part(0xffc314,0,0,0,.07,.24,.07); part(0x292734,0,-.11,0,.24,.05,.2); break;
      case 'laptop': part(0x696e7e,0,0,0,.52,.025,.3); part(0x242c44,0,.17,-.14,.52,.34,.03); break;
      case 'phone': part(0x162139,0,0,0,.11,.2,.02); part(0x7ddeff,0,0,.011,.09,.16,.005); break;
      case 'cash': part(0x779962,0,0,0,.28,.09,.13); part(0xfffcdf,0,0,0,.08,.1,.14); break;
      case 'coffee': part(0xab6c44,0,0,0,.14,.2,.14); part(0xffffff,0,.1,0,.16,.03,.16); break;
      case 'key': part(0xffbc2a,0,0,0,.18,.04,.04); part(0xffbc2a,.1,0,0,.09,.09,.09,sphere); break;
      case 'server': part(0x202733,0,0,0,.46,.65,.38); part(0x55ffcc,0,.1,.2,.34,.05,.02); break;
      default: part(0xb87d4f,0,0,0,.45,.36,.42); part(0xffdeaf,0,0,0,.08,.37,.43);
    }
  }
  const gloves = [-1,1].map(side => shape(hero.root,0xff2740,side*.25,1.3,.3,.24,.23,.27,sphere));
  return { film, scene, hero, other, objects, gloves, clearView(target) {
    const delta = target.clone().sub(camera.position);
    sight.far = delta.length() - .1;
    sight.set(camera.position,delta.normalize());
    for (const obj of blockers) obj.visible = true;
    for (const hit of sight.intersectObjects(blockers,false)) hit.object.visible = false;
  }, dispose() {
    batches.forEach(batch => batch.dispose());
    for (const mat of materials.values()) mat.dispose();
    scene.children.filter(o => o.geometry && o.geometry !== cube && o.geometry !== sphere)
      .forEach(o => { o.geometry.dispose(); o.material.dispose(); });
    for (const rig of [hero,other]) rig.root.traverse(o => o.skeleton?.dispose());
    sign.dispose();
    sun.shadow.dispose();
  }};
}

const speed = action => ['run','sprint','chase'].includes(action) ? 2 : ['walk','jump','dribble'].includes(action) ? 1 : 0;

export function interpolatePose(from, to, p) {
  const turn = (to[3] - from[3] + 540) % 360 - 180;
  return from.map((v,i) => i === 3 ? v + turn*p : T.MathUtils.lerp(v,to[i],p));
}

export function simulate(ctx, film, index, p, height) {
  if (failed || renderer?.getContext().isContextLost()) return null;
  if (!renderer) return false;
  if (active?.film !== film) {
    active?.dispose();
    active = build(film);
  }
  const { hero, other, objects, scene, gloves } = active;
  const [,action,prop,angle] = film.shots[index];
  const t = (index+p)*3;
  const pace = speed(action);
  const distance = film.shots.slice(0,index).reduce((sum,s) => sum+speed(s[1]),0)+pace*p;
  const phase = distance * PI/3;
  const path = film.stage?.path;
  const [x,z,size,heading] = path
    ? interpolatePose(path[index],path[index+1],p)
    : [0,-3*cos(phase),1,sin(phase)<0 ? 180 : 0];
  const dir = cos(heading*PI/180) < 0 ? -1 : 1;
  hero.root.scale.setScalar(size);
  const lift = action === 'jump' ? 1.2*Math.abs(sin(PI*p*2)) : action === 'celebrate' ? .24*Math.abs(sin(t*6)) : 0;
  hero.root.position.set(x,lift,z);
  hero.root.rotation.set(action === 'stumble' ? .8*sin(p*PI) : 0, heading*PI/180 + (action === 'dance' ? t*4 : .08*sin(t*2)),action === 'dance' ? .19*sin(t*8) : 0);
  hero.animate(t,action === 'dance' ? 2 : pace);
  other.root.visible = ['talk','chase','box'].includes(action);
  other.root.position.set(x+(action === 'chase' ? -.53 : .55),0,z+dir*(action === 'chase' ? -1.2 : .98));
  other.root.rotation.y = hero.root.rotation.y + (action === 'chase' ? 0 : PI);
  other.animate(t+.4,action === 'chase' ? 2 : 0);
  gloves.forEach((glove,i) => {
    glove.visible = action === 'box' || film.lead === 'champ';
    glove.position.z = .32 + (action === 'box' ? .33*Math.max(0,sin(t*9+i*PI)) : 0);
  });
  const y = prop === 'ball' ? .15+.87*Math.abs(sin(t*6)) : prop === 'gas' ? .46 : 1.1;
  objects.forEach((obj,name) => {
    obj.visible = prop === name;
    obj.position.set(.37*size,y*size,prop === 'gas' ? -.45 : .24)
      .applyAxisAngle(new T.Vector3(0,1,0), heading*PI/180).add(hero.root.position);
    obj.rotation.y = t*.52;
  });

  const target = new T.Vector3(x,size+lift,z);
  let yaw = .36, radius = 3.35, elevation = 1.45;
  switch (angle) {
    case 'low': elevation = .24; break;
    case 'side': yaw = 1.3; break;
    case 'overhead': elevation = 5; radius = 3.2; break;
    case 'follow': yaw = 2.84; elevation = 1.8; break;
    case 'orbit': yaw = p*PI*1.7; break;
    case 'face': target.y = 1.48*size+lift; radius = 1.22; elevation = 1.57+lift; yaw = -.35; break;
    case 'detail':
      if (objects.has(prop)) target.copy(objects.get(prop).position);
      radius = prop === 'none' ? 2.7 : 1.6;
      elevation = 1.37;
      break;
    case 'wide': radius = 4.7; elevation = 2; break;
  }
  radius *= (1-.12*p)*size;
  elevation *= size;
  const bearing = yaw + hero.root.rotation.y - (action === 'dance' ? t*4 : 0);
  camera.position.set(target.x+radius*sin(bearing),elevation,target.z+radius*cos(bearing));
  camera.lookAt(target);
  scene.updateMatrixWorld();
  active.clearView(target);
  renderer.render(scene,camera);
  const scale = Math.max(540/486,height/864);
  ctx.drawImage(renderer.domElement,270-243*scale,height/2-432*scale,486*scale,864*scale);
  return true;
}
