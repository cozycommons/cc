import * as z from "zod/mini";

const reserved = new Set([
  "admin", "apps", "api", "auth", "chat", "www", "mail", "smtp", "ftp", "proxy",
  "status", "static", "assets", "mcp", "localhost", "default", "cc-app-edge",
  // Workers with their own hostname here.
  "arcade-rooms", "perf-ingest",
]);

const entry = z.object({
  slug: z.string().check(z.regex(/^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$/)),
  host: z.string(),
  binding: z.string().check(z.regex(/^[A-Z][A-Z0-9_]*$/)),
  project_dir: z.string(),
  owner: z.string().check(z.regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)),
  visibility: z.enum(["private", "public"]),
});

export function parseManifest(input: unknown) {
  const { apps } = z.object({ apps: z.array(entry) }).parse(input);
  for (const app of apps) {
    if (reserved.has(app.slug)) throw new Error(`Reserved Cozy App slug "${app.slug}"`);
    if (app.host !== `${app.slug}.cozycommons.dev` || app.project_dir !== `projects/${app.slug}`) {
      throw new Error(`Invalid host or project_dir for Cozy App "${app.slug}"`);
    }
  }
  for (const key of ["slug", "host", "binding"] satisfies Array<keyof z.infer<typeof entry>>) {
    if (new Set(apps.map((app) => app[key])).size !== apps.length) {
      throw new Error(`Duplicate Cozy App ${key}`);
    }
  }
  return apps;
}
