import { DurableObject } from "cloudflare:workers";
import { createHash, randomBytes } from "node:crypto";
import { TABLE_SEATS } from "./contracts/limits.ts";
import type {
  AvatarId,
  CompleteBiteInput,
  CreateTableInput,
  JoinTableInput,
  TableBiteSlot,
  TableDetail,
  TableInvite,
} from "./contracts/table.ts";
import { dayIn } from "./routes/table";
import { ApiError } from "./schemas";
import { json, sameSecret } from "./storage";

export interface TableRequests {
  create: { userId: string; id: string; input: CreateTableInput };
  join: { userId: string; input: JoinTableInput };
  detail: { userId: string };
  invite: { userId: string };
  bites: { userId: string; day: string; bites: TableBiteSlot[] };
  complete: { userId: string; input: CompleteBiteInput };
  leave: { userId: string };
}

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");

type TableRow = { id: string; name: string; tz: string; invite_hash: string; created_by: string; created_at: string };
type MemberRow = { user_id: string; seat: number; display_name: string; avatar_id: string; joined_at: string };
type BiteRow = { slot: number; bite_id: string; title: string };
type CompletionRow = { slot: number; user_id: string; score: number | null; completed_at: string };

export class SproutTableDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS tables (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, tz TEXT NOT NULL, invite_hash TEXT NOT NULL,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS table_members (
        user_id TEXT PRIMARY KEY, seat INTEGER NOT NULL UNIQUE CHECK (seat BETWEEN 1 AND ${TABLE_SEATS}),
        display_name TEXT NOT NULL, avatar_id TEXT NOT NULL, joined_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS table_bites (
        day TEXT NOT NULL, slot INTEGER NOT NULL, bite_id TEXT NOT NULL, title TEXT NOT NULL,
        PRIMARY KEY (day, slot)
      )`,
      `CREATE TABLE IF NOT EXISTS table_completions (
        day TEXT NOT NULL, slot INTEGER NOT NULL, user_id TEXT NOT NULL, score REAL, completed_at TEXT NOT NULL,
        PRIMARY KEY (day, slot, user_id)
      )`,
    ]) {
      ctx.storage.sql.exec(statement);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname.slice(1) as keyof TableRequests;
    const body: unknown = await request.json();
    try {
      return this.run(op, body);
    } catch (error) {
      if (error instanceof ApiError) return json({ detail: error.message }, error.status);
      throw error;
    }
  }

  private run(op: keyof TableRequests, body: unknown): Response {
    switch (op) {
      case "create":
        return this.create(body as TableRequests["create"]);
      case "join":
        return this.join(body as TableRequests["join"]);
      case "detail": {
        const { userId } = body as TableRequests["detail"];
        return json(this.detail(this.memberTable(userId)));
      }
      case "invite":
        return json(this.invite((body as TableRequests["invite"]).userId));
      case "bites":
        return this.lockBites(body as TableRequests["bites"]);
      case "complete":
        return this.complete(body as TableRequests["complete"]);
      case "leave": {
        const { userId } = body as TableRequests["leave"];
        this.memberTable(userId);
        this.sql("DELETE FROM table_members WHERE user_id = ?", userId);
        return json({ left: true });
      }
      default:
        return json({ detail: "Not Found" }, 404);
    }
  }

  private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return this.ctx.storage.sql.exec<T>(query, ...bindings).toArray();
  }

  private table(): TableRow | undefined {
    return this.sql<TableRow>("SELECT * FROM tables")[0];
  }

  private members(): MemberRow[] {
    return this.sql<MemberRow>("SELECT * FROM table_members ORDER BY seat");
  }

  private memberTable(userId: string): TableRow {
    const table = this.table();
    if (!table || !this.members().some((member) => member.user_id === userId)) {
      throw new ApiError(403, "You are not at this table");
    }
    return table;
  }

  private seat(userId: string, seat: number, displayName: string, avatarId: AvatarId): void {
    this.sql(
      "INSERT INTO table_members (user_id, seat, display_name, avatar_id, joined_at) VALUES (?, ?, ?, ?, ?)",
      userId,
      seat,
      displayName,
      avatarId,
      new Date().toISOString(),
    );
  }

  private create({ userId, id, input }: TableRequests["create"]): Response {
    if (this.table()) throw new ApiError(409, "This table already exists");
    this.ctx.storage.transactionSync(() => {
      this.sql(
        "INSERT INTO tables (id, name, tz, invite_hash, created_by, created_at) VALUES (?, ?, ?, '', ?, ?)",
        id,
        input.name,
        input.tz,
        userId,
        new Date().toISOString(),
      );
      this.seat(userId, 1, input.displayName, input.avatarId);
    });
    return json(this.detail(this.table()!), 201);
  }

  private join({ userId, input }: TableRequests["join"]): Response {
    const table = this.table();
    const secret = input.token.slice(input.token.indexOf(".") + 1);
    if (!table?.invite_hash || !sameSecret(digest(secret), table.invite_hash)) {
      throw new ApiError(403, "This invite link does not work any more. Ask for a new one.");
    }
    const members = this.members();
    if (members.some((member) => member.user_id === userId)) {
      this.sql(
        "UPDATE table_members SET display_name = ?, avatar_id = ? WHERE user_id = ?",
        input.displayName,
        input.avatarId,
        userId,
      );
    } else {
      const taken = new Set(members.map((member) => member.seat));
      const free = Array.from({ length: TABLE_SEATS }, (_, i) => i + 1).find((seat) => !taken.has(seat));
      if (!free) throw new ApiError(409, "This table is full");
      this.seat(userId, free, input.displayName, input.avatarId);
    }
    return json(this.detail(table));
  }

  private invite(userId: string): TableInvite {
    const table = this.memberTable(userId);
    const secret = randomBytes(32).toString("base64url");
    this.sql("UPDATE tables SET invite_hash = ?", digest(secret));
    return { tableId: table.id, token: `${table.id}.${secret}` };
  }

  private today(table: TableRow, day: string): void {
    if (day !== dayIn(table.tz, Date.now())) throw new ApiError(409, "That day is over. Refresh the table.");
  }

  private lockBites({ userId, day, bites }: TableRequests["bites"]): Response {
    const table = this.memberTable(userId);
    this.today(table, day);
    this.ctx.storage.transactionSync(() => {
      if (this.sql("SELECT 1 FROM table_bites WHERE day = ?", day).length) return;
      for (const bite of bites) {
        this.sql(
          "INSERT OR IGNORE INTO table_bites (day, slot, bite_id, title) VALUES (?, ?, ?, ?)",
          day,
          bite.slot,
          bite.biteId,
          bite.title,
        );
      }
    });
    return json(this.detail(table));
  }

  private complete({ userId, input }: TableRequests["complete"]): Response {
    const table = this.memberTable(userId);
    this.today(table, input.day);
    if (!this.sql("SELECT 1 FROM table_bites WHERE day = ? AND slot = ?", input.day, input.slot).length) {
      throw new ApiError(409, "That dish is not on the table yet");
    }
    this.sql(
      "INSERT OR IGNORE INTO table_completions (day, slot, user_id, score, completed_at) VALUES (?, ?, ?, ?, ?)",
      input.day,
      input.slot,
      userId,
      input.score,
      new Date().toISOString(),
    );
    return json(this.detail(table));
  }

  private detail(table: TableRow): TableDetail {
    const day = dayIn(table.tz, Date.now());
    return {
      id: table.id,
      name: table.name,
      tz: table.tz,
      createdBy: table.created_by,
      createdAt: table.created_at,
      day,
      members: this.members().map((member) => ({
        userId: member.user_id,
        seat: member.seat,
        displayName: member.display_name,
        avatarId: member.avatar_id as AvatarId,
        joinedAt: member.joined_at,
      })),
      bites: this.sql<BiteRow>("SELECT slot, bite_id, title FROM table_bites WHERE day = ? ORDER BY slot", day).map(
        (bite) => ({ slot: bite.slot, biteId: bite.bite_id, title: bite.title }),
      ),
      completions: this.sql<CompletionRow>(
        `SELECT slot, user_id, score, completed_at FROM table_completions
         WHERE day = ? AND user_id IN (SELECT user_id FROM table_members) ORDER BY completed_at`,
        day,
      ).map((done) => ({ slot: done.slot, userId: done.user_id, score: done.score, completedAt: done.completed_at })),
    };
  }
}
