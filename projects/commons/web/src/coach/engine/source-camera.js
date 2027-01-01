// Fixed Source standing poses use feet in inches, Source pitch/yaw, and horizontal FOV at 4:3.
export function sourceCamera(value) {
  const fields = value.split(",");
  const [x, y, z, pitch, yaw, fov] = fields.map(Number);
  if (fields.length !== 6 || fields.some(v => !v.trim() || !Number.isFinite(Number(v))) ||
      Math.abs(pitch) > 90 || fov <= 0 || fov >= 180) throw new Error("Invalid Source camera pose.");
  return {
    eye: [x * 0.0254, -y * 0.0254, (z + 64) * 0.0254],
    angles: [-yaw, -pitch],
    verticalFov: 2 * Math.atan(0.75 * Math.tan(fov * Math.PI / 360)) * 180 / Math.PI,
  };
}
