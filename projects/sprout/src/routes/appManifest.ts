import { AppManifest, appManifestPath } from "../appManifest";
import { askObject } from "../failures";
import { json } from "../storage";

export const appVersionPath = "/api/version";

export const isAppManifestPath = (path: string) => path === appManifestPath || path === appVersionPath;

/** Static assets answer a missing file with index.html, so anything that is not a manifest is a 404. */
export async function appManifestRoute(request: Request, assets: Pick<Fetcher, "fetch">): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return json({ detail: "Method Not Allowed" }, 405);
  const { pathname, origin } = new URL(request.url);
  const file = await askObject(() => assets, new Request(new URL(appManifestPath, origin)));
  const answer = file.status >= 500 ? new Response(file.body, file) : await manifestAnswer(file, pathname);
  answer.headers.set("Cache-Control", "no-store");
  return request.method === "HEAD" ? new Response(null, answer) : answer;
}

async function manifestAnswer(file: Response, pathname: string): Promise<Response> {
  const manifest = AppManifest.safeParse(await file.json().catch(() => null));
  return !manifest.success
    ? json({ detail: "Not Found" }, 404)
    : json(pathname === appVersionPath ? { version: manifest.data.version } : manifest.data);
}
