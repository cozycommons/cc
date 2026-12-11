import { DurableObject } from "cloudflare:workers";

interface Env {
  ASSETS: Fetcher;
  PING: DurableObjectNamespace<PingAppDO>;
}

type PingState = {
  count: number;
  last_ping_at: string | null;
};

export class PingAppDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ping_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        count INTEGER NOT NULL,
        last_ping_at TEXT
      )
    `);
    ctx.storage.sql.exec("INSERT OR IGNORE INTO ping_state (id, count) VALUES (1, 0)");
  }

  read() {
    return this.ctx.storage.sql.exec<PingState>(
      "SELECT count, last_ping_at FROM ping_state WHERE id = 1",
    ).one();
  }

  ping() {
    return this.ctx.storage.transactionSync(() =>
      this.ctx.storage.sql.exec<PingState>(
        "UPDATE ping_state SET count = count + 1, last_ping_at = ? WHERE id = 1 RETURNING count, last_ping_at",
        new Date().toISOString(),
      ).one(),
    );
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true, app: "ping" });
    }
    if (pathname !== "/api/ping") {
      return env.ASSETS.fetch(request);
    }
    if (request.method !== "GET" && request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
    }

    const ping = env.PING.get(env.PING.idFromName("singleton"));
    const headers = { "Cache-Control": "no-store" };
    if (request.method === "GET") {
      return Response.json({
        ...await ping.read(),
        user_id: request.headers.get("X-Commons-App-User"),
        role: request.headers.get("X-Commons-App-Role"),
      }, { headers });
    }
    return Response.json(await ping.ping(), { headers });
  },
} satisfies ExportedHandler<Env>;
