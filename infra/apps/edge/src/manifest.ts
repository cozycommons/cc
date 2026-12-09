import * as z from "zod/mini";

const entry = z.object({
  slug: z.string().check(z.regex(/^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$/)),
  host: z.hostname(),
  binding: z.string().check(z.regex(/^[A-Z][A-Z0-9_]*$/)),
  project_dir: z.string(),
  owner: z.uuid(),
  visibility: z.enum(["contributors", "members", "public"]),
});

export function parseManifest(input: unknown) {
  const { apps } = z.object({ apps: z.array(entry) }).parse(input);
  for (const app of apps) {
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
