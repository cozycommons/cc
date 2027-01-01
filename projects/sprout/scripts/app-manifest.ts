import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Plugin } from "vite";
import { AppManifest, appManifestPath } from "../src/appManifest.ts";

const unserved = new Set([appManifestPath, "/_headers", "/_redirects"]);
const isServed = (path: string) => !unserved.has(path) && !path.endsWith(".map") && !path.includes("/.");
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function describeBuild(directory: string): AppManifest {
  const paths = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `/${relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/")}`)
    .filter(isServed)
    .sort();
  const files = Object.fromEntries(
    paths.map((path) => {
      const data = readFileSync(join(directory, path));
      return [path, { sha256: sha256(data), size: data.byteLength }];
    }),
  );
  const version = sha256(paths.map((path) => `${path} ${files[path].sha256}\n`).join("")).slice(0, 16);
  return AppManifest.parse({ version, files });
}

export function appManifest(): Plugin {
  return {
    name: "sprout-app-manifest",
    apply: "build",
    writeBundle: {
      order: "post",
      sequential: true,
      handler({ dir }) {
        if (!dir) throw new Error("The app manifest needs an output directory");
        writeFileSync(join(dir, appManifestPath), JSON.stringify(describeBuild(dir)));
      },
    },
  };
}
