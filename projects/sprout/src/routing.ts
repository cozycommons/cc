import { acceptsDirectSql, directSqlPath } from "./direct-sql";
import { hasMigrationToken, json } from "./storage";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RoutingEnv {
  ASSETS: Pick<Fetcher, "fetch">;
  SPROUT: { getByName(name: string): Pick<Fetcher, "fetch"> };
  MIGRATION_TOKEN?: string;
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
    return env.SPROUT.getByName(`user:${migrationUser.toLowerCase()}`).fetch(request);
  }

  if (path === directSqlPath && !acceptsDirectSql(request)) {
    return json({ detail: "Not Found" }, 404);
  }

  if (path.startsWith("/api/sprout/")) {
    const userId = request.headers.get("X-Commons-App-User");
    if (!userId || !uuid.test(userId)) {
      return json({ detail: "Authentication required" }, 401);
    }
    const name = userId.toLowerCase();
    const browserAccount = request.headers.get("X-Sprout-Account");
    if (browserAccount !== null && browserAccount.toLowerCase() !== name) {
      return json({ detail: "Authentication required" }, 401);
    }
    return env.SPROUT.getByName(`user:${name}`).fetch(request);
  }

  return env.ASSETS.fetch(request);
}
