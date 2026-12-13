import * as THREE from 'three';
import { toViewPos } from './valorantSceneLoader';

function clearChildren(group) {
  while (group.children.length) {
    const child = group.children[group.children.length - 1];
    group.remove(child);
    child.geometry?.dispose();
    for (const mat of [child.material].flat()) {
      mat?.map?.dispose();
      mat?.dispose();
    }
  }
}

function populateArc(group, data, { lineColor, popColor }) {
  clearChildren(group);
  if (!data) return;

  const pts = (data.path || []).map((p) => toViewPos(p[1], p[2], p[3]));
  if (pts.length >= 2) {
    const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
    const lineMat = new THREE.LineBasicMaterial({ color: lineColor });
    group.add(new THREE.Line(lineGeo, lineMat));
  }

  if (Array.isArray(data.bounces) && data.bounces.length) {
    const bounceGeo = new THREE.SphereGeometry(0.18, 12, 8);
    const bounceMat = new THREE.MeshBasicMaterial({ color: 0xfacc15 });
    for (const b of data.bounces) {
      const m = new THREE.Mesh(bounceGeo, bounceMat);
      m.position.copy(toViewPos(b[1], b[2], b[3]));
      group.add(m);
    }
  }

  if (Array.isArray(data.pop) && data.pop.length >= 4) {
    const popMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.36, 16, 12),
      new THREE.MeshBasicMaterial({ color: popColor }),
    );
    popMesh.position.copy(toViewPos(data.pop[1], data.pop[2], data.pop[3]));
    group.add(popMesh);
  }

  if (Array.isArray(data.coverage) && data.coverage.length) {
    const dotGeo = new THREE.SphereGeometry(0.24, 8, 6);
    const popMat = new THREE.MeshBasicMaterial({ color: 0x22c55e });
    const dodgeMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    for (const [x, y, z, dw] of data.coverage) {
      const dot = new THREE.Mesh(dotGeo, dw <= 250 ? popMat : dodgeMat);
      dot.position.copy(toViewPos(x, y, z));
      group.add(dot);
    }
  }
}

/**
 * Manages two independent 3D flash arc groups (`actual` and `better`) so
 * "Hold to compare" toggles `.visible` instantaneously with zero fetch or rebuild.
 */
export function createFlashArcs(scene) {
  const root = new THREE.Group();
  root.name = 'flash-arcs';
  const actualGroup = new THREE.Group();
  const betterGroup = new THREE.Group();
  root.add(actualGroup);
  root.add(betterGroup);
  scene.add(root);

  function setActual(data, kind = 'overhand') {
    populateArc(actualGroup, data, {
      lineColor: kind === 'overhand' ? 0xf59e0b : 0x38bdf8,
      popColor: 0x22d3ee,
    });
  }

  function setBetter(data) {
    populateArc(betterGroup, data, {
      lineColor: 0x22c55e,
      popColor: 0x4ade80,
    });
  }

  function setVisibility({ showActual = true, showBetter = true } = {}) {
    actualGroup.visible = Boolean(showActual);
    betterGroup.visible = Boolean(showBetter);
  }

  function clear() {
    clearChildren(actualGroup);
    clearChildren(betterGroup);
  }

  function dispose() {
    clear();
    scene.remove(root);
  }

  return { setActual, setBetter, setVisibility, clear, dispose };
}
