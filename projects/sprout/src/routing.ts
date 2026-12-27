import { blobRoutes, type BlobEnv } from "@cozy/app/blobs";
import type { AppUser, UserId } from "@cozy/app";
import { acceptsDirectSql, directSqlPath } from "./direct-sql";
import { askObject } from "./failures";
import { SPEECH_AGENT, speechAgentPath } from "./routes/speech";
import { hasMigrationToken, json, matchesFingerprint } from "./storage";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RoutingEnv extends BlobEnv {
  ASSETS: Pick<Fetcher, "fetch">;
  SPROUT: { getByName(name: string): Pick<Fetcher, "fetch"> };
  SPEECH: { getByName(name: string): Pick<Fetcher, "fetch"> };
  MIGRATION_TOKEN?: string;
  SPROUT_SPEECH_KEY_SHA256?: string;
}

function verifiedUser(request: Request): AppUser | null {
  const rawId = request.headers.get("X-Commons-App-User");
  if (!rawId || !uuid.test(rawId)) return null;
  const id = rawId.toLowerCase();
  const browserAccount = request.headers.get("X-Sprout-Account");
  if (browserAccount !== null && browserAccount.toLowerCase() !== id) return null;
  const rawRole = request.headers.get("X-Commons-App-Role") ?? "member";
  const role = rawRole === "owner" || rawRole === "contributor" || rawRole === "member" ? rawRole : null;
  if (!role) return null;
  return { id: id as UserId, role };
}

export function route(request: Request, env: RoutingEnv): Promise<Response> | Response {
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/health") {
    return json({ status: "ok", app: "sprout" });
  }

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
    if (!user) return json({ detail: "Authentication required" }, 401);
    const blob = blobRoutes(env, request, user);
    if (blob) return blob;
  }

  if (path.startsWith("/api/sprout/")) {
    const user = verifiedUser(request);
    if (!user) return json({ detail: "Authentication required" }, 401);
    return askObject(() => env.SPROUT.getByName(`user:${user.id}`), request);
  }

  return env.ASSETS.fetch(request);
}
