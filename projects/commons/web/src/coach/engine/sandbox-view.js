import { Matrix4, Raycaster, Vector2, Vector3 } from "three";

export function floorAtTap(hits, ceiling) {
  const world = new Matrix4();
  const normal = new Vector3();
  for (const hit of hits) {
    if (!hit.object.visible || !hit.face || hit.point.y > ceiling) continue;
    if (hit.instanceId != null) {
      hit.object.getMatrixAt(hit.instanceId, world);
      world.premultiply(hit.object.matrixWorld);
    } else {
      world.copy(hit.object.matrixWorld);
    }
    normal.copy(hit.face.normal).transformDirection(world);
    return Math.abs(normal.y) >= 0.7 ? hit.point : null;
  }
  return null;
}

export function sandboxView({ camera, controls, map, stage, gestures, cut, eyeHeight, fov, reset }) {
  const home = map.center.clone();
  const eye = new Vector3();
  const ray = new Raycaster();
  const panel = document.createElement("div");
  panel.className = "sandbox-position";
  panel.innerHTML = '<span role="status"></span><button type="button"></button>';
  const label = panel.querySelector("span");
  const button = panel.querySelector("button");
  stage.append(panel);
  const ceiling = home.y + 4;
  let mode;

  function change(next) {
    if (mode === "free") {
      controls.enableDamping = false;
      controls.update();
    }
    mode = next;
    stage.classList.toggle("sandbox-aim", next === "aim");
    if (next === "pick") {
      label.textContent = "Tap a floor to start here";
      button.textContent = "Free camera";
    } else {
      label.textContent = next === "aim" ? "Drag to aim" : "Preview from the camera";
      button.textContent = "Map overview";
    }
    cut.n.value = next === "pick" ? 1 : 0;
    cut.at.value[0].copy(home).y = ceiling;
    controls.enableZoom = controls.enablePan = next !== "aim";
    controls.enableRotate = next !== "pick";
    controls.rotateSpeed = next === "aim" ? 0.45 : 1;
    controls.maxPolarAngle = Math.PI - 0.01;
    controls.enableDamping = next === "free";
    camera.fov = next === "aim" ? fov() : 50;
    camera.near = next === "aim" ? 0.05 : 0.1;
    camera.updateProjectionMatrix();
  }

  function overview() {
    change("pick");
    const box = map.playBounds;
    const size = box?.getSize(new Vector3()) || new Vector3(110, 0, 110);
    const distance = 0.47 * Math.max(size.z, size.x / camera.aspect) / Math.tan(camera.fov * Math.PI / 360);
    controls.target.copy(home);
    camera.position.copy(home).add(new Vector3(0, distance, 0.1));
    controls.update();
    reset();
  }

  function aim(position, direction) {
    eye.copy(position);
    change("aim");
    camera.position.copy(eye);
    controls.target.copy(eye).addScaledVector(direction, 0.25);
    controls.update();
    reset();
  }

  function anchorEye() {
    if (mode !== "aim") return;
    controls.target.sub(camera.position).add(eye);
    camera.position.copy(eye);
  }

  button.onclick = () => {
    if (mode === "pick") {
      change("free");
      reset();
    } else overview();
  };

  gestures.onTap((e) => {
    if (mode !== "pick") return;
    const rect = controls.domElement.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    camera.updateMatrixWorld();
    ray.setFromCamera(new Vector2(2 * x - 1, 1 - 2 * y), camera);
    const floor = floorAtTap(ray.intersectObjects(map.walls, false), ceiling);
    if (!floor) {
      label.textContent = "Pick a flat surface inside the map";
      return;
    }
    const direction = home.clone().sub(floor).setY(0);
    if (direction.lengthSq() < 0.01) direction.set(0, 0, -1);
    direction.normalize();
    aim(floor.clone().setY(floor.y + eyeHeight), direction);
  });
  controls.addEventListener("change", anchorEye);
  overview();
  return {
    aim,
    get picking() { return mode === "pick"; },
    dispose() { controls.removeEventListener("change", anchorEye); },
  };
}
