// @vitest-environment node
import assert from "node:assert/strict";
import references from "../../../../../coach-client/app/geometry/highrise_ref_poses.json";
import { test } from "vitest";
import { sourceCamera } from "./source-camera.js";

test("T spawn vantage uses Source feet, signed angles and the 4:3 FOV rule", () => {
  const { poses } = references;
  const pose = poses.find(p => p.shot === "t-spawn-1-vantage");
  const camera = sourceCamera([...pose.setpos, ...pose.setang.slice(0, 2), 90].join(","));
  assert.deepEqual(camera.eye.map(x => Number(x.toFixed(6))), [34.6075, 61.2775, 6.731787]);
  assert.deepEqual(camera.angles, [60.018, -8.96]);
  assert.ok(Math.abs(camera.verticalFov - 73.739795) < 1e-6);
  const horizontalFov = 2 * Math.atan((16 / 9) * Math.tan(camera.verticalFov * Math.PI / 360)) * 180 / Math.PI;
  assert.ok(Math.abs(horizontalFov - 106.260205) < 1e-6);
  assert.throws(() => sourceCamera("0,,0,0,0,90"), /Invalid/);
});
