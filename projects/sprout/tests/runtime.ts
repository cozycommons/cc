import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));

export const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");

export async function bundleWorker(entry: string): Promise<string> {
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    write: false,
    external: ["cloudflare:workers", "node:*"],
    conditions: ["workerd", "worker", "browser"],
    nodePaths: [fileURLToPath(new URL("../node_modules", import.meta.url))],
  });
  return bundle.outputFiles[0].text;
}

export function sproutWorker(contents: string, secrets: Record<string, string>) {
  return {
    config: {
      name: "sprout",
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      manifest: {
        mainModule: "worker.js",
        modules: { "worker.js": { type: "esm" as const, contents } },
      },
      env: {
        APP: { type: "durable-object" as const, worker: "sprout", exportName: "SproutDO" },
        SPROUT: { type: "durable-object" as const, worker: "sprout", exportName: "SproutAppDO" },
        TABLES: { type: "durable-object" as const, worker: "sprout", exportName: "SproutTableDO" },
        SPEECH: { type: "durable-object" as const, worker: "sprout", exportName: "SpeechBrokerDO" },
        BLOBS: { type: "r2" as const, name: "cozy-sprout-blobs" },
        ...Object.fromEntries(
          Object.entries(secrets).map(([name, value]) => [name, { type: "text" as const, value }]),
        ),
      },
      exports: {
        SproutDO: { type: "durable-object" as const, storage: "sqlite" as const },
        SproutAppDO: { type: "durable-object" as const, storage: "sqlite" as const },
        SproutTableDO: { type: "durable-object" as const, storage: "sqlite" as const },
        SpeechBrokerDO: { type: "durable-object" as const, storage: "sqlite" as const },
      },
    },
  };
}
