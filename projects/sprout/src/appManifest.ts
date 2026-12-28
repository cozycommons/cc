import { z } from "zod";

export const appManifestPath = "/app-manifest.json";

/** An absolute path that needs no URL encoding, with no hidden or parent segment. */
const AppPath = z.string().regex(/^(?:\/[\w@~-][\w.@~-]*)+$/).refine((path) => !path.includes(".."));

/** The native iOS shell checks every file against this list before it uses a new copy of the site. */
export const AppManifest = z
  .object({
    version: z.string().regex(/^[0-9A-Za-z-]+$/),
    files: z.record(AppPath, z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().nonnegative() })),
  })
  .refine(({ files }) => "/index.html" in files);
export type AppManifest = z.infer<typeof AppManifest>;
