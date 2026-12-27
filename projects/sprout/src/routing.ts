import { blobRoutes, type BlobEnv } from "@cozy/app/blobs";
import type { AppUser, UserId } from "@cozy/app";
import { acceptsDirectSql, directSqlPath } from "./direct-sql";
import { askObject, unavailable } from "./failures";
import { appManifestRoute, isAppManifestPath } from "./routes/appManifest";
import { SPEECH_AGENT, speechAgentPath } from "./routes/speech";
import { hasMigrationToken, json, matchesFingerprint } from "./storage";
import { refuseTestReset, testResetPath } from "./testReset";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RoutingEnv extends BlobEnv {
  ASSETS: Pick<Fetcher, "fetch">;
  SPROUT: { getByName(name: string): Pick<Fetcher, "fetch"> };
  SPEECH: { getByName(name: string): Pick<Fetcher, "fetch"> };
  MIGRATION_TOKEN?: string;
  SPROUT_SPEECH_KEY_SHA256?: string;
}

/**
 * The learner, or the answer to send instead. A 401 makes the browser forget what it keeps for the learner,
 * so it is sent only when nobody, or somebody else, is signed in. An identity that cannot be read is a 503.
 */
function verifiedUser(request: Request): AppUser | Response {
  const signedOut = () => json({ detail: "Authentication required" }, 401);
  const rawId = request.headers.get("X-Commons-App-User");
  if (!rawId) return signedOut();
  if (!uuid.test(rawId)) return unavailable();
  const id = rawId.toLowerCase();
  const browserAccount = request.headers.get("X-Sprout-Account");
  if (browserAccount !== null && browserAccount.toLowerCase() !== id) return signedOut();
  const rawRole = request.headers.get("X-Commons-App-Role") ?? "member";
  const role = rawRole === "owner" || rawRole === "contributor" || rawRole === "member" ? rawRole : null;
  if (!role) return unavailable();
  return { id: id as UserId, role };
}

export function route(request: Request, env: RoutingEnv): Promise<Response> | Response {
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/health") {
    return json({ status: "ok", app: "sprout" });
  }

  if (isAppManifestPath(path)) return appManifestRoute(request, env.ASSETS);

  if (path.startsWith("/_admin/")) {
    if (!hasMigrationToken(request, env.MIGRATION_TOKEN)) {
      return json({ detail: "Not Found" }, 404);
    }
    const migrationUser = request.headers.get("X-Migration-User");
    if (!migrationUser || !uuid.test(migrationUser)) {
      return json({ detail: "Valid X-Migration-User required" }, 400);
    }
    return askObject(() => env.SPROUT.getByName(`user:${migrationUser.toLowerCase()}`), request);
  }

  if (path === speechAgentPath) {
    const supplied = request.headers.get("X-Sprout-Speech-Key") ?? "";
    if (!matchesFingerprint(supplied, env.SPROUT_SPEECH_KEY_SHA256 ?? "")) {
      return json({ detail: "Not Found" }, 404);
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ detail: "WebSocket upgrade required" }, 426);
    }
    return askObject(() => env.SPEECH.getByName(SPEECH_AGENT), request);
  }

  if (path === directSqlPath && !acceptsDirectSql(request)) {
    return json({ detail: "Not Found" }, 404);
  }

  if (path.startsWith("/api/blobs/") || path.startsWith("/api/release/")) {
    const user = verifiedUser(request);
    if (user instanceof Response) return user;
    const blob = blobRoutes(env, request, user);
    if (blob) return blob;
  }

  if (path.startsWith("/api/sprout/")) {
    const user = verifiedUser(request);
    if (user instanceof Response) return user;
    const refusal = path === testResetPath ? refuseTestReset(request) : null;
    if (refusal) return refusal;
    return askObject(() => env.SPROUT.getByName(`user:${user.id}`), request);
  }

  return env.ASSETS.fetch(request);
}
