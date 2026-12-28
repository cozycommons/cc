// Three draws opaque geometry first. Hidden twins use GreaterDepth and claim
// stencil once, then the visible actor writes normal depth over them.
// Transparent world effects test that depth without writing it. Only observer
// rings and explicit aiming aids ignore occlusion. Keep groups at order zero.
export const ORDER = {
  solid: 0, xray: 1, actor: 2, projectile: 3,
  shadow: 1, floor: 2, barrier: 3, tracer: 4,
  core: 5, smoke: 6, rim: 7, observer: 8, burst: 9,
  path: 10, guide: 11, aim: 12, anchor: 13,
};
export const WORLD_FX = { transparent: true, depthTest: true, depthWrite: false };
export const HUD_FX = { ...WORLD_FX, depthTest: false };
export const RECORDED = 0xff9d47;
export const HYPOTHETICAL = 0x4ef2a1;

export function fadeBarrier(mesh, alpha) {
  const mat = mesh.material;
  const fading = alpha < 0.98;
  if (mat.transparent !== fading) {
    mat.transparent = fading;
    mat.depthWrite = !fading;
    mesh.renderOrder = fading ? ORDER.barrier : ORDER.solid;
    mat.needsUpdate = true;
  }
  mat.opacity = fading ? alpha : 1;
}
