import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfigFileTextToJson } from "typescript";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { describeBuild } from "../scripts/app-manifest.ts";
import { AppManifest } from "../src/appManifest";
import { route, type RoutingEnv } from "../src/routing";

const project = fileURLToPath(new URL("..", import.meta.url));
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const folder = mkdtempSync(join(tmpdir(), "sprout-manifest-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("vite build", () => {
  const outputs = [join(folder, "first"), join(folder, "elsewhere", "second")];
  beforeAll(async () => {
    await Promise.all(
      outputs.map((outDir) =>
        build({ root: join(project, "frontend"), configFile: join(project, "vite.config.ts"), logLevel: "silent", build: { outDir, emptyOutDir: true } })),
    );
  }, 60_000);

  test("lists exactly the files on disk, each with its real hash and size", () => {
    const manifest = AppManifest.parse(JSON.parse(readFileSync(join(outputs[0], "app-manifest.json"), "utf8")));
    const onDisk = readdirSync(outputs[0], { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;
    const files = Object.entries(manifest.files);
    expect(files).toHaveLength(onDisk - 1);
    expect(files.length).toBeGreaterThan(20);
    for (const [path, { sha256: hash, size }] of files) {
      expect(statSync(join(outputs[0], path)).size, path).toBe(size);
      expect(sha256(readFileSync(join(outputs[0], path))), path).toBe(hash);
    }
    expect(Object.keys(manifest)).toEqual(["version", "files"]);
    expect(manifest.files).toHaveProperty("/index.html");
    expect(manifest.files).not.toHaveProperty("/app-manifest.json");
  });

  test("is the same for the same source, wherever it is built", () => {
    const [first, second] = outputs.map((output) => readFileSync(join(output, "app-manifest.json"), "utf8"));
    expect(second).toBe(first);
    expect(first).not.toContain(folder);
    expect(first).not.toContain(project);
    const paths = Object.keys((JSON.parse(first) as AppManifest).files);
    expect(paths).toEqual([...paths].sort());
  });
});

test("leaves out files the site does not serve, and changes version with any byte", () => {
  const directory = join(folder, "small");
  mkdirSync(join(directory, "assets"), { recursive: true });
  mkdirSync(join(directory, ".vite"));
  const names = ["index.html", "assets/app.js", "assets/app.js.map", ".vite/manifest.json", ".DS_Store", "_headers", "app-manifest.json"];
  for (const name of names) writeFileSync(join(directory, name), name);
  const before = describeBuild(directory);
  const [js, html] = [sha256("assets/app.js"), sha256("index.html")];
  expect(before).toEqual({
    version: sha256(`/assets/app.js ${js}\n/index.html ${html}\n`).slice(0, 16),
    files: { "/assets/app.js": { sha256: js, size: 13 }, "/index.html": { sha256: html, size: 10 } },
  });
  writeFileSync(join(directory, "assets/app.js"), "changed");
  expect(describeBuild(directory).version).not.toBe(before.version);
  writeFileSync(join(directory, "assets/needs encoding.js"), "");
  expect(() => describeBuild(directory)).toThrow();
});

describe("Worker", () => {
  const manifest = { version: "0123456789abcdef", files: { "/index.html": { sha256: "a".repeat(64), size: 12 } } };
  const page = () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
  const served = () => Response.json(manifest, { headers: { "Cache-Control": "public, max-age=0, must-revalidate", ETag: '"1"' } });
  const ask = async (path: string, assets: () => Response, init?: RequestInit) => {
    const fetch = vi.fn(async (_request: Request) => assets());
    const response = await route(new Request(`https://sprout.test${path}`, init), { ASSETS: { fetch } } as unknown as RoutingEnv);
    return { response, fetch };
  };

  test.each([
    ["/app-manifest.json", manifest],
    ["/api/version", { version: manifest.version }],
  ])("%s answers anyone, is never stored and passes nothing private on", async (path, body) => {
    const headers = { "X-Commons-App-User": "10000000-0000-4000-8000-00000000000a", Cookie: "a=b", "If-None-Match": '"1"' };
    for (const init of [{}, { headers }]) {
      const { response, fetch } = await ask(path, served, init);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Type")).toContain("application/json");
      expect(await response.json()).toEqual(body);
      expect(fetch.mock.calls[0][0].url).toBe("https://sprout.test/app-manifest.json");
      expect([...fetch.mock.calls[0][0].headers]).toEqual([]);
    }
    const head = await ask(path, served, { method: "HEAD" });
    expect([head.response.status, await head.response.text()]).toEqual([200, ""]);
    expect((await ask(path, served, { method: "POST" })).response.status).toBe(405);
  });

  test.each(["/app-manifest.json", "/api/version"])("%s is a 404, not the page, when there is no usable manifest", async (path) => {
    const bad = [page, () => Response.json({ version: "../x", files: manifest.files }), () => Response.json({ ...manifest, files: {} }),
      () => Response.json({ ...manifest, files: { ...manifest.files, "/../secret": manifest.files["/index.html"] } })];
    for (const assets of bad) {
      const { response } = await ask(path, assets);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ detail: "Not Found" });
    }
  });

  test.each([
    ["throws", () => { throw new Error("Network connection lost"); }],
    ["answers 503", () => new Response("down", { status: 503, headers: { "Cache-Control": "public, max-age=60" } })],
  ])("an asset store that %s is a 503 that is never stored", async (_name, assets) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const method of ["GET", "HEAD"]) {
      const { response } = await ask("/api/version", assets, { method });
      expect([response.status, response.headers.get("Cache-Control")]).toEqual([503, "no-store"]);
      expect((await response.text()) === "").toBe(method === "HEAD");
    }
  });

  test("wrangler sends the manifest to the Worker before static assets", () => {
    const { config } = parseConfigFileTextToJson("wrangler.jsonc", readFileSync(join(project, "wrangler.jsonc"), "utf8"));
    expect(config.assets.run_worker_first).toEqual(expect.arrayContaining(["/app-manifest.json", "/api/*"]));
  });
});
