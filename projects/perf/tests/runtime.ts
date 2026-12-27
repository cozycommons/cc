import { join } from "node:path";
import { build } from "esbuild";
import type { WorkerOptions } from "miniflare";

const path = (relative: string) => join(import.meta.dirname, relative);

export async function bundle(entry: string) {
  const { outputFiles } = await build({
    entryPoints: [entry], bundle: true, format: "esm", write: false, external: ["cloudflare:workers", "node:crypto"],
    // So that a package without an install of its own can bundle this app.
    alias: { "@cozy/app": path("../../../packages/cozy-app/src") },
  });
  return { mainModule: "worker.js", modules: { "worker.js": { type: "esm" as const, contents: outputFiles[0].text } } };
}

export const BASE = { compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"] };

export const perfWorker = async (): Promise<WorkerOptions> => ({
  config: {
    ...BASE,
    name: "perf",
    manifest: await bundle(path("./fixture.ts")),
    env: { PERF: { type: "durable-object", worker: "perf", exportName: "PerfDO" } },
    exports: { PerfDO: { type: "durable-object", storage: "sqlite" } },
  },
});

export const TRACE = "4f3a91c07be2d568";
export const CODE = "CZ-CJF7-A8W5";
export const OLD = "a".repeat(40);
export const NEW = "b".repeat(40);
export const NOW = Date.parse("2026-12-20T10:30:00Z");

let made = 0;
/** A different trace each time, and never one that sampling keeps. */
export const trace = () => `${(made += 1).toString(16).padStart(12, "0")}0001`;
