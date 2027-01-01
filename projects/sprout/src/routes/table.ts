import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { BITES_PER_DAY, TABLE_SEATS } from "../contracts/limits.ts";
import {
  CompleteBiteInput,
  CreateTableInput,
  JoinTableInput,
  TableBiteSlot,
  TableDay,
  type AvatarId,
  type TableDetail,
  type TableInvite,
  type TableSummary,
} from "../contracts/table.ts";
import { ApiError } from "../schemas";
import { json, sameSecret, type SproutStorage, type SqlRow } from "../storage";
import { parseBody, under, type RouteContext, type RouteHandler } from "./context";

const base = "/api/sprout/tables";

export const LockBitesInput = z.strictObject({
  day: TableDay,
  bites: z
    .array(TableBiteSlot)
    .min(1)
    .max(BITES_PER_DAY)
    .refine((bites) => new Set(bites.map((bite) => bite.slot)).size === bites.length, "One bite per slot"),
});

export function dayIn(tz: string, ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(ms);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** `invite_hash` stays in this file: a member may see everything else. */
interface TableRow extends SqlRow {
  id: string;
  name: string;
  tz: string;
  invite_hash: string;
  created_by: string;
  created_at: string;
}

interface MemberRow extends SqlRow {
  user_id: string;
  seat: number;
  display_name: string;
  avatar_id: string;
  joined_at: string;
}

type Caller = Pick<RouteContext, "storage" | "userId" | "now">;

function listTables({ storage, userId }: Caller): { tables: TableSummary[] } {
  return {
    tables: storage.query<TableSummary & SqlRow>(
      `SELECT t.id, t.name, t.tz, m.joined_at AS joinedAt FROM table_members m JOIN tables t ON t.id = m.table_id
       WHERE m.user_id = ? ORDER BY m.joined_at, t.id`,
      userId,
    ),
  };
}

function memberTable({ storage, userId }: Caller, tableId: string): TableRow {
  const [table] = storage.query<TableRow>(
    "SELECT t.* FROM tables t JOIN table_members m ON m.table_id = t.id WHERE t.id = ? AND m.user_id = ?",
    tableId,
    userId,
  );
  if (!table) throw new ApiError(403, "You are not at this table");
  return table;
}

const readMembers = (storage: SproutStorage, tableId: string) =>
  storage.query<MemberRow>("SELECT * FROM table_members WHERE table_id = ? ORDER BY seat", tableId);

function detail({ storage, now }: Caller, table: TableRow): TableDetail {
  const day = dayIn(table.tz, now());
  return {
    id: table.id,
    name: table.name,
    tz: table.tz,
    createdBy: table.created_by,
    createdAt: table.created_at,
    day,
    members: readMembers(storage, table.id).map((member) => ({
      userId: member.user_id,
      seat: member.seat,
      displayName: member.display_name,
      avatarId: member.avatar_id as AvatarId,
      joinedAt: member.joined_at,
    })),
    bites: storage.query<TableDetail["bites"][number] & SqlRow>(
      "SELECT slot, bite_id AS biteId, title FROM table_bites WHERE table_id = ? AND day = ? ORDER BY slot",
      table.id,
      day,
    ),
    completions: storage.query<TableDetail["completions"][number] & SqlRow>(
      `SELECT c.slot, c.user_id AS userId, c.score, c.completed_at AS completedAt
       FROM table_completions c JOIN table_members m ON m.table_id = c.table_id AND m.user_id = c.user_id
       WHERE c.table_id = ? AND c.day = ? ORDER BY c.completed_at`,
      table.id,
      day,
    ),
  };
}

function takeSeat({ storage, userId, now }: Caller, tableId: string, seat: number, displayName: string, avatarId: AvatarId): void {
  storage.query(
    "INSERT INTO table_members (table_id, user_id, seat, display_name, avatar_id, joined_at) VALUES (?, ?, ?, ?, ?, ?)",
    tableId,
    userId,
    seat,
    displayName,
    avatarId,
    new Date(now()).toISOString(),
  );
}

function createTable(caller: Caller, input: CreateTableInput): TableDetail {
  const { storage, userId, now } = caller;
  const id = crypto.randomUUID();
  storage.query(
    "INSERT INTO tables (id, name, tz, invite_hash, created_by, created_at) VALUES (?, ?, ?, '', ?, ?)",
    id,
    input.name,
    input.tz,
    userId,
    new Date(now()).toISOString(),
  );
  takeSeat(caller, id, 1, input.displayName, input.avatarId);
  return detail(caller, memberTable(caller, id));
}

function joinTable(caller: Caller, tableId: string, { token, displayName, avatarId }: JoinTableInput): TableDetail {
  const { storage, userId } = caller;
  const [table] = storage.query<TableRow>("SELECT * FROM tables WHERE id = ?", tableId);
  const secret = token.slice(token.indexOf(".") + 1);
  if (!table?.invite_hash || !sameSecret(digest(secret), table.invite_hash)) {
    throw new ApiError(403, "This invite link does not work any more. Ask for a new one.");
  }
  const members = readMembers(storage, tableId);
  if (members.some((member) => member.user_id === userId)) {
    storage.query(
      "UPDATE table_members SET display_name = ?, avatar_id = ? WHERE table_id = ? AND user_id = ?",
      displayName,
      avatarId,
      tableId,
      userId,
    );
  } else {
    const taken = new Set(members.map((member) => member.seat));
    const free = Array.from({ length: TABLE_SEATS }, (_, i) => i + 1).find((seat) => !taken.has(seat));
    if (!free) throw new ApiError(409, "This table is full");
    takeSeat(caller, tableId, free, displayName, avatarId);
  }
  return detail(caller, table);
}

function invite(caller: Caller, tableId: string): TableInvite {
  memberTable(caller, tableId);
  const secret = randomBytes(32).toString("base64url");
  caller.storage.query("UPDATE tables SET invite_hash = ? WHERE id = ?", digest(secret), tableId);
  return { tableId, token: `${tableId}.${secret}` };
}

function requireToday({ now }: Caller, table: TableRow, day: string): void {
  if (day !== dayIn(table.tz, now())) throw new ApiError(409, "That day is over. Refresh the table.");
}

function lockBites(caller: Caller, tableId: string, { day, bites }: z.infer<typeof LockBitesInput>): TableDetail {
  const { storage } = caller;
  const table = memberTable(caller, tableId);
  requireToday(caller, table, day);
  if (storage.query("SELECT 1 FROM table_bites WHERE table_id = ? AND day = ?", tableId, day).length === 0) {
    for (const bite of bites) {
      storage.query(
        "INSERT INTO table_bites (table_id, day, slot, bite_id, title) VALUES (?, ?, ?, ?, ?)",
        tableId,
        day,
        bite.slot,
        bite.biteId,
        bite.title,
      );
    }
  }
  return detail(caller, table);
}

function completeBite(caller: Caller, tableId: string, { day, slot, score }: CompleteBiteInput): TableDetail {
  const { storage, userId, now } = caller;
  const table = memberTable(caller, tableId);
  requireToday(caller, table, day);
  if (storage.query("SELECT 1 FROM table_bites WHERE table_id = ? AND day = ? AND slot = ?", tableId, day, slot).length === 0) {
    throw new ApiError(409, "That dish is not on the table yet");
  }
  storage.query(
    "INSERT OR IGNORE INTO table_completions (table_id, day, slot, user_id, score, completed_at) VALUES (?, ?, ?, ?, ?, ?)",
    tableId,
    day,
    slot,
    userId,
    score,
    new Date(now()).toISOString(),
  );
  return detail(caller, table);
}

function leaveTable(caller: Caller, tableId: string) {
  memberTable(caller, tableId);
  caller.storage.query("DELETE FROM table_members WHERE table_id = ? AND user_id = ?", tableId, caller.userId);
  return { left: true };
}

export const tableRoutes: RouteHandler = async (ctx) => {
  const { request, path, method, storage, openTables } = ctx;
  if (!under(path, base)) return null;

  if (path === base) {
    if (method === "GET") {
      await openTables.pending();
      return json(listTables(ctx));
    }
    if (method !== "POST") return null;
    const input = await parseBody(request, CreateTableInput);
    return json(storage.transaction(() => createTable(ctx, input)), 201);
  }

  /** Reads and checks the request first, then opens the table, then does all of the work in one step. */
  const at = async <T>(tableId: string, work: () => T) => {
    await openTables.one(tableId);
    return json(storage.transaction(work));
  };

  if (path === `${base}/join` && method === "POST") {
    const input = await parseBody(request, JoinTableInput);
    const tableId = input.token.slice(0, input.token.indexOf("."));
    return at(tableId, () => joinTable(ctx, tableId, input));
  }

  const [id, action, ...rest] = path.slice(base.length + 1).split("/");
  if (rest.length > 0 || !z.uuid().safeParse(id).success) return null;
  if (!action && method === "GET") return at(id, () => detail(ctx, memberTable(ctx, id)));
  if (action === "invite" && method === "POST") return at(id, () => invite(ctx, id));
  if (action === "bites" && method === "POST") {
    const input = await parseBody(request, LockBitesInput);
    return at(id, () => lockBites(ctx, id, input));
  }
  if (action === "completions" && method === "POST") {
    const input = await parseBody(request, CompleteBiteInput);
    return at(id, () => completeBite(ctx, id, input));
  }
  if (action === "membership" && method === "DELETE") return at(id, () => leaveTable(ctx, id));
  return null;
};
