import { afterEach, expect, test, vi } from "vitest";
import { steadyFetch } from "../frontend/src/steady";
import { route, type RoutingEnv } from "../src/routing";
import { SproutAppDO, type Env } from "../src/worker";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}));
afterEach(() => vi.unstubAllGlobals());

test("storage that cannot open is tried twice for one read, not twice per browser retry", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const exec = vi.fn(() => { throw new Error("Durable Object storage reset"); });
  const object = new SproutAppDO({ storage: { sql: { exec } } } as unknown as DurableObjectState, {} as Env);
  const env = { SPROUT: { getByName: () => object } } as unknown as RoutingEnv;
  const fetch = vi.fn(async (path: string) =>
    route(new Request(`https://sprout.test${path}`, { headers: { "X-Commons-App-User": "10000000-0000-4000-8000-00000000000a" } }), env));
  vi.stubGlobal("fetch", fetch);

  const response = await steadyFetch("/api/sprout/state");
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(exec).toHaveBeenCalledTimes(2);
});
