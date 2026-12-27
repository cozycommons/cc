import { lazy, useState, type ComponentType } from "react";

/** Like `lazy`, but a view that has already loaded shows at once: React holds a Suspense fallback for 300 ms. */
export function lazyView<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let loaded: ComponentType<Props> | null = null;
  const preload = async () => (loaded = await load());
  const Lazy = lazy(async () => ({ default: await preload() })) as unknown as ComponentType<Props>;
  function View(props: Props) {
    const [Shown] = useState(() => loaded ?? Lazy);
    return <Shown {...props} />;
  }
  return Object.assign(View, { preload });
}
