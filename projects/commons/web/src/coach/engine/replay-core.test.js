import React from "react";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as THREE from "three";
import CoachViewer3D from "../CoachViewer3D.jsx";
import { cs2 } from "./cs2-viewer.js";
import { runViewer } from "./replay-core.js";

vi.mock("./replay-core.js", async original => ({ runViewer: vi.fn((await original()).runViewer) }));
vi.mock("three", async original => ({
  ...await original(),
  WebGLRenderer: class {
    domElement = document.createElement("canvas");
    info = { render: { calls: 0, triangles: 0 }, memory: { geometries: 0, textures: 0 },
      programs: [], reset: vi.fn() };
    render = vi.fn();
    setSize = vi.fn();
    setPixelRatio = vi.fn();
    forceContextLoss = vi.fn();
    dispose = vi.fn();
  },
}));

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    createRadialGradient: () => ({ addColorStop() {} }), fillRect() {}, clearRect() {}, setTransform() {},
  });
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 123));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(query, load = vi.fn()) {
  const map = { load, dispose: vi.fn(), walls: [], callouts: [], center: new THREE.Vector3() };
  const game = {
    ...cs2, createMap: () => map,
    sourceCamera: () => ({ eye: [0, 0, 1], angles: [0, 0], verticalFov: 70 }),
    moments: async () => ({ moments: [] }),
    round: async () => ({
      map: "sample", round: 0, rounds: [{ n: 0 }], start: 0, end: 10,
      shots: [], kills: [], events: [], flashes: [], players: {}, tracks: {},
    }),
  };
  const { unmount } = render(React.createElement(CoachViewer3D, {
    gameId: "cs2", localSession: { game, query }, playlist: [],
  }));
  const controller = runViewer.mock.results.at(-1).value;
  return { map, controller, unmount, viewer: window.kayo3d };
}

test("reference cameras clean up on repeated React mounts and ignore stale calls", async () => {
  const disconnect = vi.spyOn(ResizeObserver.prototype, "disconnect");
  const listeners = vi.spyOn(window, "addEventListener");
  for (let i = 1; i <= 2; i++) {
    const { viewer, map, controller, unmount } = mount("map=sample&cam=test");
    const { renderer, scene } = viewer;
    const reference = await viewer.reference;
    const signal = listeners.mock.calls.findLast(([name]) => name === "keydown")[2].signal;
    const geometry = new THREE.BoxGeometry();
    const free = vi.spyOn(geometry, "dispose");
    scene.add(new THREE.Mesh(geometry), new THREE.Mesh(geometry));
    expect(renderer.render).toHaveBeenCalledTimes(1);
    for (const name of ["seek", "jumpTo", "play", "reviewClip", "getShareState", "setViewerMode"]) {
      expect(controller[name]).toBeTypeOf("function");
    }
    unmount();
    controller.dispose();
    reference.pose("late");
    expect(reference.png()).toBeNull();
    expect(signal.aborted).toBe(true);
    expect(renderer.render).toHaveBeenCalledTimes(1);
    expect(free).toHaveBeenCalledTimes(1);
    expect(map.dispose).toHaveBeenCalledTimes(1);
    expect(renderer.dispose).toHaveBeenCalledTimes(1);
    expect(renderer.forceContextLoss).toHaveBeenCalledTimes(1);
    expect(renderer.domElement.parentNode).toBeNull();
    expect(disconnect).toHaveBeenCalledTimes(i);
    expect(window.kayo3d).toBeUndefined();
  }
  expect(requestAnimationFrame).not.toHaveBeenCalled();
});

test("a reference map finishing after unmount cannot redraw or replace the next viewer", async () => {
  const load = Promise.withResolvers();
  const first = mount("map=a&cam=one", () => load.promise);
  first.unmount();
  const next = mount("map=b&cam=two");
  load.resolve();
  expect(await first.viewer.reference).toBeNull();
  expect(first.viewer.renderer.render).not.toHaveBeenCalled();
  expect(window.kayo3d).toBe(next.viewer);
  await next.viewer.reference;
  next.unmount();
});

test("a settled replay skips draws and unmount cancels the scheduled frame", async () => {
  const { viewer, unmount } = mount("replay=sample&view=round");
  await vi.waitFor(() => expect(viewer.round?.map).toBe("sample"));
  const frame = requestAnimationFrame.mock.calls.at(-1)[0];
  const now = performance.now();
  frame(now);
  frame(now + 17);
  frame(now + 34);
  expect(viewer.stats.renders).toBe(1);
  expect(viewer.renderer.render).toHaveBeenCalledTimes(1);
  expect(viewer.stats.p50).toBe(0);
  unmount();
  expect(cancelAnimationFrame).toHaveBeenCalledWith(123);
  frame(now + 51);
  expect(viewer.renderer.render).toHaveBeenCalledTimes(1);
});
