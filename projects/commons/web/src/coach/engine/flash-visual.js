import { ORDER, RECORDED, WORLD_FX } from "./replay-layers.js";
import { disposeObjects } from "./replay-resources.js";

// An original replay effect. All animation is a function of the round clock:
// the recorded and hypothetical passes can alternate on this same pool.
const TAIL_SECONDS = 0.085;
const SEGMENTS = 7;
const BURST_SECONDS = 0.24;

function sample(rows, t, out, setW) {
  let lo = 0, hi = rows.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  const a = rows[lo], b = rows[hi];
  const u = b[0] === a[0] ? 0 : Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0])));
  setW(out, a[1] + (b[1]-a[1])*u, a[2] + (b[2]-a[2])*u, a[3] + (b[3]-a[3])*u);
}

// Soft luminous core and diffraction flare. Use a generated alpha mask so the
// renderer needs neither a downloaded texture nor a bloom post-process.
function mask(THREE, burst) {
  const size = 64, bytes = new Uint8Array(size * size * 4).fill(255);
  for (let i=0; i<size*size; i++) {
    const x = (i % size + 0.5) * 2 / size - 1;
    const y = (Math.floor(i/size) + 0.5) * 2 / size - 1;
    const r = Math.hypot(x,y);
    const rays = burst ? Math.exp(-Math.min(Math.abs(x),Math.abs(y))*40) * 1.6 : 0;
    const rim = burst ? 0.65 * Math.exp(-((r-0.65)**2)*900) : 0;
    const glow = Math.max(0, 1-r)**2 * (1.6 + rays);
    bytes[4*i+3] = Math.round(255 * Math.min(1, glow + rim));
  }
  const texture = new THREE.DataTexture(bytes, size, size);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export function createFlashVisual(THREE, parent, setW) {
  const pool = new THREE.Group();
  pool.name = "Flash effect";
  parent.add(pool);
  const body = new THREE.Group();
  body.name = "Flash in flight";
  pool.add(body);
  const material = color => new THREE.MeshBasicMaterial({ color, toneMapped:false });
  const casing = material(0x24203a), core = material(0xfff4b0);
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(.085,.085,.24,8), core);
  barrel.renderOrder = ORDER.projectile;
  body.add(barrel);
  const cap = new THREE.CylinderGeometry(.092,.107,.078,8);
  for (const sign of [-1,1]) {
    const end = new THREE.Mesh(cap, casing);
    end.position.y = sign*.095;
    end.rotation.x = sign<0 ? Math.PI : 0;
    end.renderOrder = ORDER.projectile;
    body.add(end);
  }
  const tail = new THREE.InstancedMesh(new THREE.CylinderGeometry(1,1,1,5,1,true),
    new THREE.MeshBasicMaterial({color:RECORDED, ...WORLD_FX, opacity:.85, toneMapped:false}), SEGMENTS);
  tail.name = "Flash wake";
  tail.renderOrder = ORDER.path;
  tail.frustumCulled = false;
  pool.add(tail);
  function sprite(name, color, map) {
    const item = new THREE.Sprite(new THREE.SpriteMaterial({
      color, map, ...WORLD_FX, toneMapped:false
    }));
    item.name = name;
    item.renderOrder = ORDER.burst;
    pool.add(item);
    return item;
  }
  const glow = sprite("Flash glow", 0xff604f, mask(THREE,false));
  glow.material.blending=THREE.AdditiveBlending;
  const flare = sprite("Flash flare", 0xffefbb, mask(THREE,true));
  const up = new THREE.Vector3(0,1,0), segment = new THREE.Object3D();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), delta = new THREE.Vector3();

  function hide() { pool.visible=false; }
  hide();
  function update(f,t,camera,width,pathColor = RECORDED) {
    const pop = f?.pop;
    if (!pop || t>=pop[0]+BURST_SECONDS) return hide();
    const age=t-pop[0], rows=f.path;
    if (age<0 && (!rows?.length || t<rows[0][0] || t<(f.t ?? rows[0][0]))) return hide();
    pool.visible=true;
    body.visible=tail.visible=age<0;
    if (age>=0) {
      const part=age/BURST_SECONDS;
      setW(flare.position,pop[1],pop[2],pop[3]);
      glow.position.copy(flare.position);
      glow.material.color.setHex(0xffc98f);
      glow.material.opacity=(1-part)**2;
      glow.scale.setScalar(2+part*4);
      flare.visible=true;
      flare.scale.setScalar(1.5+Math.sqrt(part)*4);
      flare.material.opacity=1-part;
      flare.material.rotation=.32;
      return;
    }
    tail.material.color.setHex(pathColor);
    const elapsed=t-rows[0][0];
    const bounce=f.bounces?.[0]?.[0];
    const winding=bounce!=null && t>=bounce;
    const progress=winding ? (t-bounce)/(pop[0]-bounce) : 0;
    const charge=winding ? .45+.35*progress+.2*Math.cos(progress*Math.PI*6) : 0;
    sample(rows,t,body.position,setW);
    body.rotation.set(elapsed*13,elapsed*7,elapsed*4);
    glow.position.copy(body.position);
    glow.material.color.setHex(winding ? 0xffaf40 : 0xff544b);
    glow.material.opacity=.88+.12*charge;
    // Keep the optical halo legible on phones without enlarging the mesh
    // or bypassing the depth buffer at the edge of cover.
    const metresPerPixel=camera && width ?
      2*camera.position.distanceTo(body.position)*Math.tan(camera.fov*Math.PI/360)*camera.aspect/width : 0;
    const halo=Math.max(1.18,Math.min(3,16*metresPerPixel));
    glow.scale.setScalar(halo*(1+charge*.75));
    flare.visible=winding;
    flare.position.copy(body.position);
    flare.material.opacity=.52+.48*charge;
    flare.material.rotation=progress*2;
    flare.scale.setScalar(halo*(.73+charge*.54));

    // Re-sample a short span of the flight instead of accumulating a line or
    // connecting the two different flights when playback switches panels.
    a.copy(body.position);
    tail.count=0;
    for (let i=1; i<=SEGMENTS; i++) {
      const when=Math.max(rows[0][0],t-i*TAIL_SECONDS/SEGMENTS);
      sample(rows,when,b,setW);
      delta.subVectors(a,b);
      const length=delta.length();
      if (length>.001) {
        const radius=.057*(1-(i-1)/SEGMENTS);
        segment.scale.set(radius,length,radius);
        segment.position.lerpVectors(a,b,.5);
        segment.quaternion.setFromUnitVectors(up,delta.normalize());
        segment.updateMatrix();
        tail.setMatrixAt(tail.count++,segment.matrix);
      }
      if (when===rows[0][0]) break;
      a.copy(b);
    }
    tail.instanceMatrix.needsUpdate=true;
  }
  function dispose() {
    if (!pool.parent) return;
    disposeObjects([pool]);
  }
  return { update, hide, dispose };
}
