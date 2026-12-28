// @vitest-environment node
import { ORDER } from "./replay-layers.js";
import assert from "node:assert/strict";
import { test } from "vitest";
import * as THREE from "three";
import { createStudyScene } from "./study-scene.js";

function setup(ground) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const controls = { target: new THREE.Vector3() };
  const walls = [];
  const W = (x, y, z) => new THREE.Vector3(x / 100, z / 100, y / 100);
  return {
    ...createStudyScene({ scene, camera, W, controls, ground, walls: ground ? undefined : () => walls }),
    addWall(center, size) {
      const wall = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshBasicMaterial());
      wall.position.set(...center);
      scene.add(wall);
      wall.updateMatrixWorld();
      walls.push(wall);
    },
    scene, camera, target: controls.target,
    item: name => scene.getObjectByName(name),
  };
}

test("shorter peek walks back along the recorded approach to the opponent at contact", () => {
  const study = setup();
  const round = { tracks: {
    me: [[4, 0, 0, 90], [4.5, 100, 0, 90], [5, 100, 20, 90]],
    them: [[4.5, 300, 20, 90], [5, 400, 20, 90]],
  } };
  const selection = { round, mode: "movement", me: "me", enemy: "them", contact: 5, alternative: true };
  study.update({ ...selection, t: 5 });
  const pose = study.camera.position.clone();
  const ghost = study.item("Hypothetical shorter peek");
  assert.ok(ghost.position.distanceTo(new THREE.Vector3(0.7, 0.9, 0)) < 1e-10);
  const contact = study.item("Recorded contact").position;
  assert.ok(contact.distanceTo(new THREE.Vector3(1, 0.11, 0.2)) < 1e-10);
  assert.ok(study.item("Hypothetical stop"));
  const sightline = study.item("Hypothetical sightline at contact").geometry.getAttribute("position");
  assert.ok(Math.abs(sightline.getY(0) - 1.66) < 1e-6);
  assert.equal(sightline.getX(1), 4);
  assert.ok(study.camera.position.y > 2);
  assert.ok(Math.abs(study.target.y - 1.45) < 1e-10);
  assert.ok(study.item("Recorded approach").isInstancedMesh);
  for (const [name, color] of [["Recorded approach", 0xff9d47], ["Hypothetical shorter peek", 0x4ef2a1]]) {
    const item = study.item(name);
    assert.equal(item.material.color.getHex(), color);
    assert.equal(item.material.depthTest, true);
    assert.equal(item.material.depthWrite, false);
    assert.equal(item.renderOrder, item === ghost ? ORDER.guide : ORDER.path);
  }

  study.update({ ...selection, t: 4.1 });
  assert.ok(!study.camera.position.equals(pose));
  study.update({ ...selection, t: 5 });
  assert.ok(study.camera.position.equals(pose));
  assert.equal(study.item("Hypothetical shorter peek"), ghost);
  study.update({ ...selection, t: 5, alternative: false });
  assert.equal(study.item("Hypothetical shorter peek"), undefined);
  assert.ok(study.item("Recorded approach"));
});

test("the shorter peek stays within the contiguous recorded track", () => {
  const study = setup();
  const round = { tracks: { me: [[2, 0, 0, 90], [4.9, 200, 0, 90], [5, 210, 0, 90]] } };
  study.update({ round, mode: "movement", me: "me", contact: 5, t: 5, alternative: true });
  assert.ok(study.item("Recorded contact"));
  assert.equal(study.item("Recorded approach").count, 1);
  assert.equal(study.item("Hypothetical shorter peek"), undefined);
  study.update({ round, mode: "movement", me: "me", contact: 4, t: 4 });
  assert.equal(study.scene.children.length, 0);
});

test("utility follows replay time and switches focus to the simulated throw", () => {
  const study = setup();
  const round = {};
  const flash = { path: [[10, 0, 0, 100], [11, 200, 0, 100]], pop: [11, 200, 0, 100] };
  const preview = { path: [[10, 0, 0, 100]], pop: [12, 0, 300, 200] };
  const selection = { round, mode: "utility", flash, preview };
  study.update({ ...selection, t: 10.5 });
  assert.deepEqual(study.target.toArray(), [1, 1, 0]);
  assert.ok(study.item("Recorded flash flight"));
  assert.ok(study.item("Simulated flash flight"));
  assert.equal(study.item("Recorded flash projectile").visible, true);
  assert.equal(study.item("Recorded flash pop").visible, false);

  study.update({ ...selection, t: 11.2, alternative: true });
  assert.ok(study.target.distanceTo(new THREE.Vector3(0, 1.6, 1.8)) < 1e-10);
  assert.equal(study.item("Recorded flash projectile").visible, false);
  assert.equal(study.item("Recorded flash pop").visible, true);
  assert.equal(study.item("Simulated flash projectile").visible, true);
  const pose = study.camera.position.clone();
  study.update({ ...selection, t: 11.2, alternative: true });
  assert.ok(study.camera.position.equals(pose));

  study.update({ ...selection, t: 9, alternative: true });
  assert.equal(study.item("Recorded flash pop").visible, false);
  assert.equal(study.item("Simulated flash projectile").visible, false);
  assert.deepEqual(study.target.toArray(), [0, 1, 0]);
});

test("pop-only evidence does not invent a trajectory and leaving study disposes its overlays", () => {
  const study = setup();
  const round = { tracks: { me: [[3, 0, 0, 90]] } };
  study.update({ round, mode: "movement", me: "me", contact: 3, t: 3 });
  assert.ok(study.item("Recorded contact"));
  study.update({
    round, mode: "utility", t: 3,
    flash: { t: 2, at: [1, 2], z: 3, pop: [3, 200, 0, 100] },
  });
  assert.equal(study.item("Recorded contact"), undefined);
  assert.equal(study.item("Recorded flash flight"), undefined);
  const pop = study.item("Recorded flash pop");
  assert.equal(pop.visible, true);
  let disposals = 0;
  pop.geometry.addEventListener("dispose", () => disposals++);
  pop.material.addEventListener("dispose", () => disposals++);
  study.update({ mode: "overview" });
  study.clear();
  assert.equal(study.scene.children.length, 0);
  assert.equal(disposals, 2);
});


test("movement switches shoulder when a nearby wall clips the default view", () => {
  const study = setup();
  const round = { tracks: { me: [[4.5, 0, 0, 90], [5, 100, 0, 90]] } };
  const update = { round, mode: "movement", me: "me", contact: 5, t: 5 };
  study.update(update);
  assert.ok(study.camera.position.z < 0);
  study.addWall([0.75, 2, -1], [0.2, 4, 1.98]);
  study.update(update);
  assert.ok(study.camera.position.z > 0);
  assert.ok(study.camera.position.distanceTo(study.target) > 2);
  const gaze = study.camera.getWorldDirection(new THREE.Vector3());
  assert.ok(gaze.y > -0.3);
});

test("study holds either shoulder or the front through doorway jitter and resets on rewind", () => {
  let primary = 2, other = 2;
  const study = setup({
    rayDistance({ direction }) {
      return 0.18 + (direction.x > 0 ? 2 : direction.z < 0 ? primary : other);
    },
  });
  const round = { tracks: { me: [[4.5, 0, 0, 90], [5, 100, 0, 90]] } };
  function view(t = 5) {
    study.update({ round, mode: "movement", me: "me", contact: 5, t });
    if (study.camera.position.x > study.target.x) return "front";
    return study.camera.position.z > 0 ? "other" : "default";
  }
  assert.equal(view(), "default");
  primary = 1.28;
  assert.equal(view(), "default");
  primary = 1.18;
  assert.equal(view(), "other");
  primary = 1.32;
  assert.equal(view(), "other");
  primary = other = 1.15;
  assert.equal(view(), "front");
  for (const reach of [1.29, 1.31, 1.29, 1.38]) {
    primary = other = reach;
    assert.equal(view(), "front");
  }
  other = 1.42;
  assert.equal(view(), "other");
  assert.equal(view(4.9), "default");
});

test("utility stays under a low ceiling and keeps the current flight centered", () => {
  const study = setup();
  study.addWall([0, 1.35, 0], [12, 0.1, 12]);
  const flash = { path: [[10, 0, 0, 100]], pop: [11, 200, 0, 100] };
  study.update({ round: {}, mode: "utility", flash, t: 10.5 });
  assert.ok(study.camera.position.y < 1.3);
  assert.ok(study.camera.position.distanceTo(study.target) > 1);
  const gaze = study.camera.getWorldDirection(new THREE.Vector3());
  assert.ok(gaze.y > -0.3);
  assert.deepEqual(study.target.toArray(), [1, 1, 0]);
});
