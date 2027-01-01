// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Box3, Vector3 } from 'three';
import { cutawayHeight } from '@cozy/apartment-3d/camera.js';
import { buildArchitecture, clipWall, closedFloors } from '@cozy/apartment-3d/architecture.js';
import { splitWalls } from '@cozy/apartment-3d/segments.js';
import { createStudioMaterials, floorTop } from '@cozy/apartment-3d/materials.js';
import { ResourcePool } from '@cozy/apartment-3d/resources.js';
import { buildFurniture } from '@cozy/apartment-3d/furniture.js';

const wall = { id: 'a', width: 4, height: 3, x: 0, z: 0, thickness: 0.12, rotation: 0 };
const door = { id: 'door', hostWallId: 'a', x: 0, z: 0, width: 1, height: 2, sill: 0, rotation: 0, kind: 'door' };
const model = { rooms: [], furniture: [], bounds: { minX: -2, maxX: 2, minZ: 0, maxZ: 4 } };

describe('wall sections', () => {
  it('cuts one doorway across antiparallel overlapping walls with a real lintel', () => {
    const input = { ...model, walls: [wall, { ...wall, id: 'b', x: 1, rotation: Math.PI }], openings: [door] };
    const parts = splitWalls(input);
    expect(parts.reduce((total, part) => total + part.width, 0)).toBeCloseTo(5);
    expect(parts.filter((part) => part.opening)).toHaveLength(1);
    const pool = new ResourcePool();
    const { root, refs } = buildArchitecture(input, createStudioMaterials({ resources: pool }));
    const opening = refs.objects.get('door');
    opening.updateMatrixWorld();
    const lintel = opening.children.find((mesh) => mesh.userData.base === 2);
    expect(new Box3().setFromObject(lintel).min.y).toBeCloseTo(floorTop + 2);
    const jambs = opening.children.filter((mesh) => mesh.userData.base === 0);
    expect(jambs).toHaveLength(2);
    for (const jamb of jambs) expect(Math.abs(jamb.position.x) - jamb.scale.x / 2).toBeGreaterThan(0.45);
    clipWall(opening, 0.48);
    expect(opening.children.filter((mesh) => mesh.visible)).toEqual(jambs);
    pool.track(root);
    pool.disposeAll();
  });

  it('creates window sills, glazing and a header and never bridges open boundaries', () => {
    const window = { ...door, kind: 'window', sill: 0.9, height: 1.2 };
    const walls = [wall, { ...wall, id: 'b', z: 4 }, ...[-2, 2].map((x) => ({ ...wall, id: String(x), x, z: 2, rotation: Math.PI / 2 }))];
    const input = { ...model, walls, openings: [window] };
    expect(closedFloors(splitWalls(input))).toHaveLength(1);
    expect(closedFloors(splitWalls({ ...input, walls: walls.slice(1) }))).toEqual([]);
    const pool = new ResourcePool();
    const mats = createStudioMaterials({ resources: pool });
    const { root, refs } = buildArchitecture(input, mats);
    const group = refs.objects.get('door');
    const parts = (material) => group.children.filter((m) => m.material === material);
    expect(parts(mats.wall).map((m) => m.scale.y)).toEqual([expect.closeTo(0.865), expect.closeTo(0.9)]);
    expect(parts(mats.casing).some((m) => m.userData.top === 0.9)).toBe(true);
    expect(parts(mats.darkMetal)).toHaveLength(5);
    const [pane] = parts(mats.glass);
    expect(pane.scale.y).toBeCloseTo(1.2);
    const [cap] = parts(mats.wallCap);
    clipWall(group, 0.48);
    expect(cap.visible).toBe(true);
    expect(cap.position.y - cap.scale.y / 2).toBeCloseTo(0.48);
    expect(pane.visible).toBe(false);
    clipWall(group, 1.5);
    expect(cap.visible).toBe(false);
    expect(pane.position.y - pane.scale.y / 2).toBeCloseTo(0.9);
    clipWall(group, 3);
    expect(pane.scale.y).toBeCloseTo(1.2);
    expect(cap.visible).toBe(true);
    pool.track(root);
    pool.disposeAll();
  });

  it('clips jambs, headers, mullions and glass to the moving cut plane and restores them', () => {
    const resources = new ResourcePool();
    const materials = createStudioMaterials({ resources });
    const input = {
      ...model, walls: [{ ...wall, width: 6, roomId: 'living', side: -1 }],
      openings: [{ ...door, x: -1.5 }, { ...door, id: 'pane', kind: 'window', x: 1, width: 2, sill: 0.2 }],
    };
    const { root, refs } = buildArchitecture(input, materials);
    resources.track(root);
    const camera = new Vector3(0, 5, 9), target = new Vector3(0, 1, 0);
    const openings = refs.walls.filter((group) => group.userData.opening);
    expect(openings).toHaveLength(2);
    for (const group of openings) {
      const original = group.children.map((mesh) => [mesh.position.y, mesh.scale.y, mesh.visible]);
      const sill = cutawayHeight(group, camera, target, 'auto');
      expect(sill).toBeCloseTo(0.48);
      for (const level of [2.25, 1.98, sill]) {
        clipWall(group, level);
        group.updateMatrixWorld();
        for (const mesh of group.children) {
          if (!mesh.visible || mesh.userData.cap) continue;
          const bounds = new Box3().setFromObject(mesh);
          expect(bounds.max.y).toBeLessThanOrEqual(floorTop + level + 1e-6);
          expect(bounds.min.y).toBeCloseTo(floorTop + mesh.userData.base);
        }
      }
      expect(group.children.some((mesh) => mesh.visible)).toBe(true);
      clipWall(group, cutawayHeight(group, camera, target, 'full'));
      expect(group.children.map((mesh) => [mesh.position.y, mesh.scale.y, mesh.visible])).toEqual(original);
    }
    resources.disposeAll();
  });

  it('lowers only a facing exterior, restoring full height overhead, inside or on command', () => {
    const target = new Vector3(0, 1, 0);
    const camera = new Vector3(0, 5, 9);
    const group = {
      position: new Vector3(0, 0, 2),
      userData: { height: 3, roomSides: ['living', null], normal: { x: 0, z: 1 } },
    };
    expect(cutawayHeight(group, camera, target, 'auto')).toBeCloseTo(0.48);
    expect(cutawayHeight(group, camera, target, 'full')).toBe(3);
    expect(cutawayHeight(group, new Vector3(0, 30, 4), target, 'auto')).toBe(3);
    expect(cutawayHeight(group, new Vector3(0, 5, -9), target, 'auto')).toBe(3);
    const grazing = cutawayHeight(group, new Vector3(9, 5, 2.5), target, 'auto');
    expect(grazing).toBeGreaterThan(0.48);
    expect(grazing).toBeLessThan(3);
    group.userData.roomSides[1] = 'kitchen';
    expect(cutawayHeight(group, camera, target, 'auto')).toBe(3);
  });

  it('assigns the named room finish to the polygon traced from its walls', () => {
    const walls = [wall, { ...wall, id: 'b', z: 4 }, ...[-2, 2].map((x) => ({ ...wall, id: String(x), x, z: 2, rotation: Math.PI / 2 }))];
    const resources = new ResourcePool();
    const materials = createStudioMaterials({ resources });
    for (const name of ['Kitchen', 'Bathroom', 'Hall', 'Bedroom']) {
      const { root, refs } = buildArchitecture({
        ...model, rooms: [{ id: 'r', name }], walls: walls.map((w) => ({ ...w, roomId: 'r' })), openings: [],
      }, materials);
      resources.track(root);
      expect(refs.roomFloors.get('r').material).toBe(/Kitchen|Bathroom/.test(name) ? materials.tileFloor : materials.woodFloor);
    }
    resources.disposeAll();
  });

  it('recognizes T junctions and ignores dangling segments without closing open plans', () => {
    const walls = [wall, { ...wall, id: 'b', z: 4 }, ...[-2, 0, 2].map((x) => ({
      ...wall, id: String(x), x, z: 2, rotation: Math.PI / 2,
    })), { ...wall, id: 'spur', width: 1, x: 0.5, z: 2 }];
    const faces = closedFloors(splitWalls({ walls, openings: [] }));
    expect(faces).toHaveLength(2);
    expect(faces.flat().some(({ x }) => x === 1)).toBe(false);
    expect(closedFloors(splitWalls({ walls: walls.slice(1), openings: [] }))).toEqual([]);
  });

  it('uses simple geometry for very large plans', () => {
    const resources = new ResourcePool();
    const materials = createStudioMaterials({ resources });
    const walls = Array.from({ length: 801 }, (_, id) => ({ ...wall, id, z: id }));
    const furniture = [{ id: 'seat', kind: 'sofa', width: 2, depth: 1, x: 0, z: 0 }];
    const { root, refs } = buildArchitecture({ ...model, walls, furniture, openings: [] }, materials);
    expect(refs.walls).toHaveLength(walls.length);
    expect(refs.walls[0].children).toHaveLength(2);
    expect(refs.walls.every((group) => group.children.every((mesh) => !mesh.castShadow))).toBe(true);
    expect(refs.objects.get('seat').children).toHaveLength(1);
    resources.track(root);
    resources.disposeAll();
  });

  it('sweeps ten thousand coincident spans without duplicating geometry', () => {
    const walls = Array.from({ length: 10000 }, (_, id) => ({ ...wall, id }));
    expect(splitWalls({ walls, openings: [] })).toHaveLength(1);
  });
});

it('builds scaled multipart furnishings and replaces invalid imported heights', () => {
  const pool = new ResourcePool();
  const materials = createStudioMaterials({ resources: pool });
  for (const kind of ['bed', 'sectional', 'desk', 'chair', 'dining table', 'dining set', 'coffee table', 'counter', 'cabinet', 'fridge', 'stove', 'sink', 'vanity', 'tub', 'shower', 'rug', 'other']) {
    const root = pool.track(buildFurniture({ kind, x: 0, z: 0, width: 1.2, depth: 0.8, elevation: -1, height: 0.127 }, materials));
    const { min, max } = new Box3().setFromObject(root);
    expect(root.children.length).toBeGreaterThan(1);
    expect(max.x - min.x).toBeCloseTo(1.2);
    expect(max.z - min.z).toBeCloseTo(0.8);
    if (kind === 'rug') expect(min.y).toBeGreaterThan(floorTop);
    else {
      expect(min.y).toBeCloseTo(floorTop);
      expect(max.y - min.y).toBeGreaterThan(0.15);
    }
  }
  pool.disposeAll();
});
