export function disposeObjects(roots, extra = []) {
  const resources = new Set(extra), images = new Set();
  for (const root of roots) {
    if (!root) continue;
    root.removeFromParent();
    root.traverse(object => {
      if (object.isInstancedMesh) resources.add(object);
      if (object.skeleton) resources.add(object.skeleton);
      if (object.geometry && !object.isSprite) resources.add(object.geometry);
      if (object.shadow) resources.add(object.shadow);
      if (!object.material) return;
      for (const material of [object.material].flat()) {
        if (!material || resources.has(material)) continue;
        resources.add(material);
        for (const value of Object.values(material)) {
          if (!value?.isTexture) continue;
          resources.add(value);
        }
      }
    });
  }
  for (const resource of resources) {
    if (resource.isTexture && resource.image?.close) images.add(resource.image);
    resource.dispose();
  }
  for (const image of images) image.close();
}
