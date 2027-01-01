// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "vitest";
import * as THREE from "three";
import { createFlashVisual } from "./flash-visual.js";

const flight = {
  t: 7, path: [[7,0,30,150],[7.5,1000,30,150],[8,500,30,150]],
  bounces: [[7.5,1000,30,150]], pop: [8,500,30,150]
};

function setup() {
  const parent = new THREE.Group();
  const setW = (p,x,y,z) => p.set(x/100,z/100,y/100);
  const visual = createFlashVisual(THREE,parent,setW);
  return { ...visual, pool:parent.children[0], find:name=>parent.getObjectByName(name) };
}

test("the projectile has a short wake, depth-tested glow and conditional windup", () => {
  const {pool,find,update} = setup();
  assert.equal(pool.visible,false);
  update(flight,7.4);
  const body=find("Flash in flight"), tail=find("Flash wake"), flare=find("Flash flare");
  assert.ok(body.position.distanceTo(new THREE.Vector3(8,1.5,.3))<1e-8);
  assert.ok(tail.count>1);
  const m=new THREE.Matrix4();
  for (let i=0; i<tail.count; i++) {
    tail.getMatrixAt(i,m);
    assert.ok(m.elements[12]>6.3 && m.elements[12]<8);
  }
  assert.equal(flare.visible,false);
  update(flight,7.55);
  assert.equal(flare.visible,true);
  assert.ok(flare.position.equals(body.position));
  const size=flare.scale.x;
  update(flight,7.72);
  assert.notEqual(flare.scale.x,size);
  update({...flight,bounces:[]},7.72);
  assert.equal(flare.visible,false);
  pool.traverse(o=>{if(o.material)assert.equal(o.material.depthTest,true)});
});

test("alternating actual, simulated and paused frames do not mix trails or retain burst state", () => {
  const {pool,find,update,hide} = setup();
  const other={t:7,path:[[7,0,100,0],[9,0,100,300]],pop:[9,0,100,300]};
  update(flight,7.7);
  const body=find("Flash in flight"), tail=find("Flash wake"), flare=find("Flash flare");
  const wake=tail.instanceMatrix.array.slice(), origin=body.position.clone();
  const opacity=flare.material.opacity;
  assert.equal(tail.material.color.getHex(),0xff9d47);
  assert.equal(tail.material.depthWrite,false);
  assert.equal(flare.material.depthWrite,false);
  update(other,7.7,null,0,0x4ef2a1);
  assert.equal(tail.material.color.getHex(),0x4ef2a1);
  assert.equal(body.position.z,1);
  assert.notDeepEqual(tail.instanceMatrix.array,wake);
  update(flight,8);
  assert.equal(body.visible,false);
  assert.equal(tail.visible,false);
  assert.ok(flare.position.equals(new THREE.Vector3(5,1.5,.3)));
  update(flight,8.25);
  assert.equal(pool.visible,false);
  update(flight,7.7);
  assert.equal(body.visible,true);
  assert.equal(find("Flash wake"),tail);
  assert.equal(tail.material.color.getHex(),0xff9d47);
  assert.deepEqual(tail.instanceMatrix.array,wake);
  assert.ok(body.position.equals(origin));
  assert.equal(flare.material.opacity,opacity);
  hide();
  assert.equal(pool.visible,false);
});

test("a known pop without a recorded path has no invented flight", () => {
  const {pool,find,update}=setup();
  update(flight,6.9);
  assert.equal(pool.visible,false);
  update({pop:flight.pop},7.95);
  assert.equal(pool.visible,false);
  update({pop:flight.pop},8.08);
  assert.equal(pool.visible,true);
  assert.equal(find("Flash in flight").visible,false);
  assert.equal(find("Flash flare").visible,true);
  update(null,8.08);
  assert.equal(pool.visible,false);
});

test("disposing the flash detaches its pool and frees each shared resource once", () => {
  const { pool, dispose } = setup();
  const released = new Map();
  pool.traverse(object => {
    for (const resource of [object.material, object.material?.map, !object.isSprite && object.geometry,
      object.isInstancedMesh && object]) {
      if (!resource || released.has(resource)) continue;
      released.set(resource, 0);
      resource.addEventListener("dispose", () => released.set(resource, released.get(resource) + 1));
    }
  });
  dispose();
  dispose();
  assert.equal(pool.parent, null);
  assert.equal([...released.keys()].filter(r => r.isTexture).length, 2);
  for (const count of released.values()) assert.equal(count, 1);
});
