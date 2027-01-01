import { publicRoutes, singleton } from "@cozy/app/http";
import { sqliteObject } from "@cozy/app/worker";

interface Env {
  ASSETS: Fetcher;
  PING: DurableObjectNamespace<PingAppDO>;
}

type PingState = {
  count: number;
  last_ping_at: string | null;
};

export class PingAppDO extends sqliteObject<Env>({
  schema: `
    CREATE TABLE IF NOT EXISTS ping_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      count INTEGER NOT NULL,
      last_ping_at TEXT
    );
    INSERT OR IGNORE INTO ping_state (id, count) VALUES (1, 0);
  `,
}) {
  read() {
    return this.db.query<PingState>("SELECT count, last_ping_at FROM ping_state WHERE id = 1").one();
  }

  ping() {
    return this.db.transaction(() =>
      this.db.query<PingState>(
        "UPDATE ping_state SET count = count + 1, last_ping_at = ? WHERE id = 1 RETURNING count, last_ping_at",
        new Date().toISOString(),
      ).one(),
    );
  }
}

const headers = { "Cache-Control": "no-store" };

export default publicRoutes<Env>({
  "/health": { GET: () => Response.json({ ok: true, app: "ping" }) },
  "/api/ping": {
    GET: async (request, env) => Response.json({
      ...await singleton(env.PING).read(),
      user_id: request.headers.get("X-Commons-App-User"),
      role: request.headers.get("X-Commons-App-Role"),
    }, { headers }),
    POST: async (_, env) => Response.json(await singleton(env.PING).ping(), { headers }),
  },
});
