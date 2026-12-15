import { describe, expect, it, vi } from "vitest";
import { EventDispatcher, Matrix4, PerspectiveCamera, Vector3 } from "three";
import { floorAtTap, sandboxView } from "./sandbox-view.js";

const floor = (y, normal = new Vector3(0, 1, 0)) => ({
  face: { normal },
  point: new Vector3(3, y, 5),
  object: { visible: true, matrixWorld: new Matrix4() },
});

describe("Sandbox placement", () => {
  it("ignores cut roofs and rejects walls in front of a floor", () => {
    const landing = floor(1);
    expect(floorAtTap([floor(8), landing], 4)).toEqual(landing.point);
    const wall = floor(2);
    wall.instanceId = 0;
    wall.object.getMatrixAt = (_, matrix) => matrix.makeRotationX(Math.PI / 2);
    expect(floorAtTap([wall, landing], 4)).toBeNull();
  });

  it("keeps the release point fixed while aiming and restores the overview", () => {
    const controls = Object.assign(new EventDispatcher(), { target: new Vector3(), update: vi.fn() });
    const stage = document.createElement("div");
    const camera = new PerspectiveCamera(50, 1, 0.1, 2000);
    const cut = { n: { value: 0 }, at: { value: [new Vector3()] } };
    const view = sandboxView({
      camera, controls, stage, cut, eyeHeight: 1.66, map: { center: new Vector3() },
      gestures: { onTap: vi.fn() }, fov: () => 75, reset: vi.fn(),
    });
    expect(view.picking).toBe(true);
    const position = new Vector3(10, 2, -7);
    view.aim(position, new Vector3(0, 0, -1));
    expect(cut.n.value).toBe(0);
    expect(controls.maxPolarAngle).toBeGreaterThan(Math.PI / 2);
    camera.position.y -= 0.2;
    controls.dispatchEvent({ type: "change" });
    expect(camera.position).toEqual(position);
    expect(controls.target.y).toBeGreaterThan(position.y);
    stage.querySelector("button").click();
    expect(view.picking).toBe(true);
    expect(controls.enableZoom).toBe(true);
    expect(cut.n.value).toBe(1);
    view.dispose();
  });
});
