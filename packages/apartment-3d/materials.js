import { BoxGeometry, Mesh, MeshStandardMaterial } from 'three';
import { surfaceMaps, worldUVs } from './textures.js';

export const floorTop = 0.025;

export function createStudioMaterials({ resources, theme = 'light' }) {
  const own = (value) => resources.own(resources, value);
  const materials = { cube: own(new BoxGeometry()) };
  function finish(color, roughness, metalness = 0, extra) {
    return own(new MeshStandardMaterial({ color, roughness, metalness, ...extra }));
  }
  function textured(color, roughness, surface, bumpScale) {
    return finish(color, roughness, 0, {
      ...surfaceMaps(resources, surface), bumpScale, userData: { surface },
    });
  }
  Object.assign(materials, {
    wall: textured(0xfafcff, 0.94, 'plaster', 0.018),
    wallCap: finish(0x586879, 0.52),
    casing: finish(0xf3f6fa, 0.46),
    ground: textured(0xbfcad5, 0.87, 'tile', 0.032),
    woodFloor: textured(0xd9aa78, 0.64, 'plank', 0.06),
    tileFloor: textured(0xdde3e8, 0.83, 'tile', 0.045),
    countertop: textured(0xf5f7fb, 0.51, 'stone', 0.014),
    walnut: textured(0x805039, 0.6, 'plank', 0.025),
    oak: textured(0xcb9768, 0.66, 'plank', 0.025),
    cabinet: finish(0xc2ccd5, 0.55),
    fabric: textured(0xa6acb3, 0.98, 'weave', 0.075),
    slate: textured(0x435368, 0.95, 'weave', 0.075),
    bedding: textured(0xf7f9ff, 0.94, 'weave', 0.043),
    rug: textured(0x778491, 1, 'rug', 0.12),
    accent: finish(0x196d70, 0.76),
    selection: finish(0x0080eb, 0.5),
    darkMetal: finish(0x232c38, 0.34, 0.7),
    steel: finish(0xb6c3d0, 0.32, 0.85),
    brass: finish(0xbd9058, 0.35, 0.78),
    glass: finish(0xa3d3f5, 0.08, 0.36, { transparent: true, opacity: 0.3, depthWrite: false, envMapIntensity: 2.1 }),
    mirror: finish(0xdceafa, 0.07, 0.93, { envMapIntensity: 1.6 }),
    whiteCeramic: finish(0xf9fcff, 0.27),
    burnerIdle: finish(0x14202b, 0.42),
    tvScreen: finish(0x101925, 0.18),
    ptacBody: finish(0xe4ebef, 0.62),
    vacuumBody: finish(0x252c33, 0.48),
    emissiveOff: finish(0xf3f6fa, 0.58),
  });
  materials.setTheme = (theme) => {
    const dark = theme === 'dark';
    materials.wall.color.setHex(dark ? 0x657489 : 0xfafcff);
    materials.wallCap.color.setHex(dark ? 0xa7b6c9 : 0x586879);
    materials.casing.color.setHex(dark ? 0x344154 : 0xf3f6fa);
    materials.ground.color.setHex(dark ? 0x273444 : 0xbfcad5);
    materials.cabinet.color.setHex(dark ? 0x394757 : 0xc2ccd5);
    materials.woodFloor.color.setHex(dark ? 0x97684c : 0xd9aa78);
    materials.tileFloor.color.setHex(dark ? 0x8492a3 : 0xdde3e8);
    materials.selection.color.setHex(dark ? 0x55c6ff : 0x0080eb);
  };
  materials.setTheme(theme);
  return materials;
}

export function box(parent, materials, material, w, h, d, x, y, z) {
  const finish = materials[material] ?? material;
  const mesh = new Mesh(materials.cube, finish);
  mesh.scale.set(w, h, d);
  mesh.position.set(x, y, z);
  if (finish.map && finish.userData.surface) {
    const scale = mesh.scale.clone().multiply(parent.scale);
    mesh.geometry = worldUVs(materials.cube.clone(), finish.userData.surface, scale);
  }
  mesh.castShadow = !finish.transparent;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}
