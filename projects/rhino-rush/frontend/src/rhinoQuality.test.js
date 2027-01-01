// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import * as T from 'three';
import { batchScenery, breakableWall } from './rhinoBatches';
import { followCamera } from './rhinoCamera';
import { rhinoControls } from './rhinoControls';
import { lighting } from './rhinoLighting';
import { rhinoQuality } from './rhinoQuality';

describe('Rhino rendering', () => {
  it('scales down continuously, recovers cautiously and counts both passes of a frame', () => {
    const old = globalThis.__cozyPerf;
    const sun = new T.DirectionalLight();
    let ratio = 1;
    let tick;
    const info = {
      render: {},
      reset() {
        this.render.calls = this.render.triangles = 0;
      },
    };
    const renderer = {
      info,
      setAnimationLoop: (fn) => (tick = fn),
      getPixelRatio: () => ratio,
      setPixelRatio: (value) => (ratio = value),
    };
    const quality = rhinoQuality(renderer, sun, 2);
    const perf = globalThis.__cozyPerf;
    quality.loop(() => {
      for (let i = 0; i < 2; i++) {
        info.render.calls += 3;
        info.render.triangles += 40;
      }
    });
    let now = 0;
    const advance = (frames, ms) => {
      for (let i = 0; i < frames; i++) tick((now += ms));
    };
    try {
      tick(0);
      advance(32, 34);
      advance(40, 28);
      advance(50, 22);
      expect(perf.snapshot()).toMatchObject({
        ready: true,
        drawCalls: 6,
        triangles: 80,
        frames: 122,
        onePctLowMs: 34,
        hitchesOver16: 122,
        shadowSize: 512,
        pixelRatio: 0.7,
      });
      document.dispatchEvent(new Event('visibilitychange'));
      advance(1, 3000);
      advance(240, 1000 / 60);
      expect(ratio).toBe(0.7);
      advance(1200, 1000 / 60);
      expect(perf.snapshot()).toMatchObject({ windowFrames: 1200, shadowSize: 1536, pixelRatio: 1.5 });
      advance(5, 1100);
      expect(perf.snapshot()).toMatchObject({ pixelRatio: 1.25, maxMs: 1100, freezesOver100: 5 });
      perf.resetWindow();
      expect(perf.snapshot()).toMatchObject({ frames: 0, avgMs: null });
    } finally {
      quality.dispose();
    }
    expect(tick).toBeNull();
    expect(globalThis.__cozyPerf).toBe(old);
  });

  it('restores the previous tier on 50 Hz and 30 fps refresh-capped displays', () => {
    for (const frameMs of [20, 1000 / 30]) {
      const sun = new T.DirectionalLight();
      let ratio = 1;
      let tick;
      const info = { render: { calls: 1, triangles: 10 }, reset() {} };
      const renderer = {
        info,
        setAnimationLoop: (fn) => (tick = fn),
        getPixelRatio: () => ratio,
        setPixelRatio: (value) => (ratio = value),
      };
      const quality = rhinoQuality(renderer, sun, 2);
      quality.loop(() => {});
      let now = 0;
      try {
        tick(0);
        for (let i = 0; i < Math.ceil(10000 / frameMs); i++) tick((now += frameMs));
        expect(ratio).toBe(1.25);
        expect(sun.shadow.mapSize.x).toBe(1024);
      } finally {
        quality.dispose();
      }
    }
  });

  it('backs off instead of oscillating when a higher tier is too heavy', () => {
    const sun = new T.DirectionalLight();
    let ratio = 1;
    let changes = 0;
    let tick;
    const info = { render: { calls: 1, triangles: 10 }, reset() {} };
    const renderer = {
      info,
      setAnimationLoop: (fn) => (tick = fn),
      getPixelRatio: () => ratio,
      setPixelRatio: (value) => {
        if (value !== ratio) changes++;
        ratio = value;
      },
    };
    const quality = rhinoQuality(renderer, sun, 2);
    quality.loop(() => {});
    let now = 0;
    try {
      changes = 0;
      tick(0);
      while (now < 60000) {
        const ms = ratio >= 1.5 ? 24 : 16.5;
        tick((now += ms));
      }
      expect(changes).toBeLessThanOrEqual(6);
      expect(ratio).toBe(1.25);
    } finally {
      quality.dispose();
    }
  });

  it('keeps the light stable across sub-texel motion in every palette', () => {
    const scene = new T.Scene();
    scene.background = new T.Color();
    scene.fog = new T.FogExp2();
    const sun = new T.DirectionalLight();
    const sky = new T.SphereGeometry();
    const rig = lighting(scene, sun, new T.HemisphereLight(), sky);
    const colors = new Set();
    for (const name of ['trail', 'canyon', 'snow', 'rush', 'manor', 'flight']) {
      rig.light(name);
      colors.add(sun.color.getHex());
      rig.track(new T.Vector3());
      const right = new T.Vector3().crossVectors(sun.up, sun.position).normalize();
      rig.track(right.clone().multiplyScalar(0.0001));
      expect(sun.target.position.dot(right)).toBeCloseTo(0, 8);
    }
    expect(colors.size).toBe(6);
  });

  it('reuses each wall buffer through a burst and clears restored walls without debris', () => {
    const world = new T.Group();
    const shapes = new Map();
    const walls = [false, true, false].map((frozen, i) =>
      breakableWall(world, shapes, new T.MeshStandardMaterial(), 0, 1, -20 * i, frozen),
    );
    expect(world.children.map((mesh) => mesh.count)).toEqual([36, 36, 36]);
    const ice = world.children[1];
    const buffer = ice.instanceMatrix;
    const dispose = vi.spyOn(ice, 'dispose');
    walls[0].clear();
    walls[0].step(0.1);
    expect(world.children[0].visible).toBe(false);
    walls[1].burst();
    walls[1].step(0.1);
    expect(ice.instanceMatrix).toBe(buffer);
    expect(ice.visible).toBe(true);
    expect(ice.geometry.type).toBe('ConeGeometry');
    walls[1].step(0.8);
    expect(ice.visible).toBe(false);
    expect(walls.map((w) => w.broken)).toEqual([true, true, false]);
    world.clear();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('batches snow in parent space while leaving independently animated objects alone', () => {
    const parent = new T.Group();
    const geometry = new T.SphereGeometry();
    const material = new T.MeshStandardMaterial();
    const moving = new T.Mesh(geometry, material);
    const tree = new T.Group();
    tree.name = 'evergreen';
    tree.position.set(1, 2, 3);
    tree.scale.setScalar(2);
    parent.add(tree, moving);
    for (let i = 0; i < 5; i++) {
      const snow = new T.Mesh(geometry, material);
      snow.position.y = i;
      tree.add(snow);
    }
    batchScenery(parent);
    const batch = parent.children.find((child) => child.isInstancedMesh);
    const m = new T.Matrix4();
    batch.getMatrixAt(4, m);
    expect(new T.Vector3().setFromMatrixPosition(m).toArray()).toEqual([1, 10, 3]);
    expect(parent.children).toEqual([moving, batch]);
  });
});

it('follows consistently across frame rates, softens jumps and snaps on reset', () => {
  const follow = followCamera();
  for (const rate of [30, 60, 120]) {
    follow.reset();
    follow.track(new T.Vector3(), 0);
    const target = new T.Vector3(1, 1, -1);
    let focus;
    for (let i = 0; i < rate / 10; i++) focus = follow.track(target, 1 / rate);
    expect(focus.x).toBeCloseTo(1 - Math.exp(-0.1 / 0.12), 6);
    expect(focus.z).toBeCloseTo(-focus.x, 6);
    expect(focus.y).toBeLessThan(focus.x);
    follow.reset();
    expect(follow.track(target, 1 / rate)).toEqual(target);
  }
});

it('tracks simultaneous fingers, rejects stick drift and releases only the cancelled control', () => {
  const current = { stick: { x: 0, y: 0 }, look: vi.fn() };
  const { look, stick } = rhinoControls({ current });
  const currentTarget = {
    firstChild: { style: {} },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    setPointerCapture: vi.fn(),
  };
  const event = (pointerId, clientX) => ({ currentTarget, pointerId, clientX, clientY: 50 });
  stick.onPointerDown(event(1, 53));
  expect(current.stick.x).toBe(0);
  look.onPointerDown(event(2, 100));
  stick.onPointerMove(event(1, 90));
  stick.onPointerDown(event(3, 0));
  stick.onLostPointerCapture(event(3, 0));
  expect(current.stick.x).toBe(1);
  look.onPointerMove(event(2, 107));
  expect(current.look).toHaveBeenCalledWith(7, 0);
  stick.onPointerCancel(event(1, 90));
  expect(current.stick.x).toBe(0);
  look.onPointerMove(event(2, 110));
  expect(current.look).toHaveBeenLastCalledWith(3, 0);
  look.onTouchCancel({ targetTouches: [] });
  look.onPointerMove(event(2, 112));
  expect(current.look).toHaveBeenCalledTimes(2);
});

it('releases stale stick capture if the button unmounts or remounts mid-hold', () => {
  const current = { stick: { x: 0, y: 0 }, look: vi.fn() };
  const { stick } = rhinoControls({ current });
  const makeButton = () => ({
    firstChild: { style: {} },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    setPointerCapture: vi.fn(),
  });
  const first = makeButton();
  const second = makeButton();
  stick.ref(first);
  stick.onPointerDown({ currentTarget: first, pointerId: 1, clientX: 90, clientY: 50 });
  expect(current.stick.x).toBe(1);
  stick.onPointerMove({ currentTarget: second, pointerId: 1, clientX: 95, clientY: 50 });
  expect(current.stick.x).toBe(0);
  expect(first.firstChild.style.transform).toBe('');
  expect(second.firstChild.style.transform).toBeUndefined();
  stick.onPointerDown({ currentTarget: second, pointerId: 1, clientX: 90, clientY: 50 });
  expect(current.stick.x).toBe(1);
  stick.ref(null);
  expect(current.stick.x).toBe(0);
  expect(second.firstChild.style.transform).toBe('');
});
