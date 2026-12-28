import {
  Box3, Color, DirectionalLight, HemisphereLight, PCFShadowMap, PMREMGenerator, PointLight, Vector3,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export function studioLights(scene, renderer, resources) {
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  const sky = new HemisphereLight(0xf1f8ff, 0x8796ae, 1.65);
  const rim = new DirectionalLight(0xc6deff, 0.68);
  rim.position.set(-4, 3, -5);
  const sun = new DirectionalLight(0xfffaf4, 2.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.bias = -0.00025;
  sun.shadow.normalBias = 0.018;
  resources.own(resources, sun.shadow);
  scene.add(sky, rim, sun, sun.target);
  scene.environmentIntensity = 0.38;

  function environment() {
    if (!renderer.isWebGLRenderer || !renderer.getContext?.() || !renderer.setRenderTarget) return;
    resources.disposeOwned(environment);
    scene.environment = null;
    const room = new RoomEnvironment();
    const generator = new PMREMGenerator(renderer);
    try {
      const target = generator.fromScene(room, 0.04, 0.1, 100, { size: 128 });
      scene.environment = resources.own(environment, target).texture;
    } finally {
      room.dispose();
      generator.dispose();
    }
  }
  environment();

  function place({ minX, maxX, minZ, maxZ, height }) {
    const bounds = new Box3(new Vector3(minX, -0.15, minZ), new Vector3(maxX, height + 0.06, maxZ));
    const center = bounds.getCenter(sun.target.position);
    const extent = bounds.getSize(new Vector3()).length();
    sun.position.set(0.65, 1.45, 0.85).normalize().multiplyScalar(extent + 2).add(center);
    sun.target.updateMatrixWorld();
    sun.updateMatrixWorld();
    sun.shadow.updateMatrices(sun);
    const camera = sun.shadow.camera;
    const { min, max } = bounds.applyMatrix4(camera.matrixWorldInverse).expandByScalar(0.45);
    Object.assign(camera, {
      left: min.x, right: max.x, bottom: min.y, top: max.y,
      near: Math.max(0.01, -max.z), far: -min.z,
    });
    camera.updateProjectionMatrix();
    sun.shadow.updateMatrices(sun);
  }

  function mode(name) {
    const sleep = name === 'sleep', movie = name === 'movie';
    sun.intensity = sleep ? 0.25 : movie ? 0.42 : name === 'away' ? 1.55 : 2.5;
    sun.color.setHex(sleep ? 0x7c97c2 : movie ? 0xdba974 : 0xfffaf4);
    sky.intensity = sleep ? 0.35 : movie ? 0.7 : 1.65;
    rim.intensity = sleep ? 0.09 : movie ? 0.18 : 0.68;
    scene.environmentIntensity = sleep ? 0.07 : movie ? 0.14 : 0.38;
  }

  return {
    sky, sun, rim, place, mode, environment,
    theme(dark) { scene.background = new Color(dark ? 0x121c2a : 0xe7edf4); },
  };
}

export function localLights(scene) {
  const lights = Array.from({ length: 4 }, () => new PointLight(0xffffff, 0, 5.5, 1.7));
  scene.add(...lights);
  return (sources, selectedId) => {
    const active = sources.filter((source) => source.intensity > 0).sort((a, b) =>
      Number(b.id === selectedId) - Number(a.id === selectedId) || b.intensity - a.intensity);
    lights.forEach((light, index) => {
      const source = active[index];
      light.intensity = source?.intensity ?? 0;
      if (source) {
        light.color.setHex(source.color);
        light.position.copy(source.position);
      }
    });
  };
}
