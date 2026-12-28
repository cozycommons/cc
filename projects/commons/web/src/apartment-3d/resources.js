export class ResourcePool {
  owners = new Map();
  counts = new Map();
  disposed = new WeakSet();

  own(owner, resource) {
    if (!resource?.dispose || this.disposed.has(resource)) return resource;
    if (!this.owners.has(owner)) this.owners.set(owner, new Set());
    const resources = this.owners.get(owner);
    if (resources.has(resource)) return resource;
    resources.add(resource);
    this.counts.set(resource, (this.counts.get(resource) ?? 0) + 1);
    if (resource.isMaterial) {
      for (const value of Object.values(resource)) {
        if (value?.isTexture && !value.isRenderTargetTexture) this.own(owner, value);
      }
    }
    return resource;
  }

  track(root) {
    root.traverse((node) => {
      this.own(root, node.geometry);
      this.own(root, node.shadow);
      for (const material of [node.material].flat()) this.own(root, material);
    });
    return root;
  }

  disposeOwned(owner) {
    owner.removeFromParent?.();
    for (const resource of this.owners.get(owner) ?? []) {
      const remaining = this.counts.get(resource) - 1;
      if (remaining) this.counts.set(resource, remaining);
      else {
        this.counts.delete(resource);
        this.disposed.add(resource);
        resource.dispose();
      }
    }
    this.owners.delete(owner);
  }

  disposeAll() {
    for (const owner of this.owners.keys()) this.disposeOwned(owner);
  }
}
