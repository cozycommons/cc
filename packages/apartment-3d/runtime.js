import { ACESFilmicToneMapping, PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { studioLights } from './lighting.js';
import { createStudioMaterials } from './materials.js';
import { createCameraRig } from './camera.js';
import { ResourcePool } from './resources.js';

export function createScheduler(draw) {
  let frame = null;
  let last = null;
  let elapsed = 0;
  let paused = false;
  let disposed = false;
  function invalidate() {
    if (!paused && !disposed && !document.hidden && frame === null) frame = requestAnimationFrame(tick);
  }
  function stop() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = last = null;
  }
  function tick() {
    frame = null;
    if (paused || disposed || document.hidden) return;
    const now = performance.now();
    const dt = last === null ? 1 / 60 : Math.min((now - last) / 1000, 0.05);
    elapsed += dt;
    last = now;
    if (draw(dt, elapsed)) invalidate();
    if (frame === null) last = null;
  }
  function visibility() {
    if (document.hidden || paused) stop();
    else invalidate();
  }
  document.addEventListener('visibilitychange', visibility);
  return {
    invalidate,
    pause(value) { paused = value; visibility(); },
    dispose() {
      disposed = true;
      stop();
      document.removeEventListener('visibilitychange', visibility);
    },
  };
}

export function mountRuntime(container, callbacks, setup) {
  const scene = new Scene();
  const pool = new ResourcePool();
  const camera = new PerspectiveCamera(38, 1, 0.02, 200);
  camera.position.set(0, 8, 9);
  const cleanup = [];
  const onDispose = (fn) => cleanup.push(fn);
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    pool.track(scene);
    for (const fn of cleanup.reverse()) fn();
  }
  try {
    const renderer = new WebGLRenderer({ antialias: true });
    const canvas = renderer.domElement;
    onDispose(() => {
      pool.disposeAll();
      canvas.remove();
      renderer.dispose();
      renderer.forceContextLoss();
    });
    container.appendChild(canvas);
    const materials = createStudioMaterials({ resources: pool });
    const lights = studioLights(scene, renderer, pool);
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    let app;
    const scheduler = createScheduler((dt, elapsed) => {
      const moving = rig.update(dt);
      const animating = app.frame?.(dt, elapsed);
      renderer.render(scene, camera);
      app.afterRender?.();
      return moving || animating;
    });
    onDispose(scheduler.dispose);
    const { invalidate } = scheduler;
    const rig = createCameraRig(camera, canvas, container, invalidate);
    onDispose(rig.dispose);
    const listen = (target, type, handler) => {
      target?.addEventListener?.(type, handler);
      onDispose(() => target?.removeEventListener?.(type, handler));
    };
    listen(canvas, 'webglcontextlost', (e) => {
      e.preventDefault();
      scheduler.pause(true);
      callbacks.onContextLost?.();
    });
    listen(canvas, 'webglcontextrestored', () => {
      lights.environment();
      scheduler.pause(false);
      callbacks.onContextRestored?.();
    });
    const coarse = window.matchMedia?.('(pointer: coarse)');
    function resize() {
      const width = Math.max(container.clientWidth, 1);
      const height = Math.max(container.clientHeight, 1);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, coarse?.matches ? 1.5 : 2));
      renderer.setSize(width, height);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      rig.resize();
      invalidate();
    }
    const observer = new ResizeObserver(resize);
    onDispose(() => observer.disconnect());
    observer.observe(container);
    listen(coarse, 'change', resize);
    listen(window, 'resize', resize);
    resize();
    app = setup({ scene, camera, rig, renderer, canvas, pool, materials, lights, invalidate, onDispose });
    const scheme = window.matchMedia?.('(prefers-color-scheme: dark)');
    const root = document.documentElement;
    const theme = () => {
      const attr = container.closest('[data-theme]')?.getAttribute('data-theme');
      const dark = attr === 'dark' || (attr !== 'light' && (root.classList.contains('dark') ||
        (!root.classList.contains('light') && scheme?.matches)));
      const name = dark ? 'dark' : 'light';
      container.parentElement?.setAttribute('data-studio', name);
      materials.setTheme(name);
      lights.theme(dark);
      app.theme?.(Boolean(dark));
      invalidate();
    };
    const mutations = new MutationObserver(theme);
    onDispose(() => mutations.disconnect());
    for (let node = container; node; node = node.parentElement) {
      mutations.observe(node, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    }
    listen(scheme, 'change', theme);
    theme();
    return {
      ...app.api,
      setCameraPreset: rig.setCameraPreset,
      setCutaway: rig.setCutaway,
      fitBounds: () => rig.fitBounds(),
      update(props) { app.update(props); invalidate(); },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
