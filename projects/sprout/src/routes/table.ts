import { z } from "zod";
import { BITES_PER_DAY } from "../contracts/limits.ts";
import {
  CompleteBiteInput,
  CreateTableInput,
  JoinTableInput,
  TableBiteSlot,
  TableDay,
  type TableDetail,
  type TableSummary,
} from "../contracts/table.ts";
import { ApiError } from "../schemas";
import type { TableRequests } from "../tableObject";
import { json, type SproutStorage, type SqlRow } from "../storage";
import { parseBody, under, type RouteHandler, type SproutServices } from "./context";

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

interface MyTableRow extends SqlRow {
  table_id: string;
  name: string;
  joined_at: string;
}

function ask<Op extends keyof TableRequests>(
  services: SproutServices,
  tableId: string,
  op: Op,
  body: TableRequests[Op],
): Promise<Response> {
  if (!services.tables) throw new ApiError(503, "Tables are not available");
  return services.tables
    .getByName(`table:${tableId}`)
    .fetch(new Request(`https://table/${op}`, { method: "POST", body: JSON.stringify(body) }));
}

async function remember(storage: SproutStorage, response: Response, now: number): Promise<Response> {
  if (!response.ok) return response;
  const table = (await response.clone().json()) as TableDetail;
  storage.query(
    `INSERT INTO my_tables (table_id, name, joined_at) VALUES (?, ?, ?)
     ON CONFLICT(table_id) DO UPDATE SET name = excluded.name`,
    table.id,
    table.name,
    new Date(now).toISOString(),
  );
  return response;
}

async function listTables(storage: SproutStorage, services: SproutServices, userId: string) {
  const rows = storage.query<MyTableRow>("SELECT * FROM my_tables ORDER BY joined_at");
  const tables = await Promise.allSettled(
    rows.map(async (row): Promise<TableSummary | null> => {
      const response = await ask(services, row.table_id, "detail", { userId });
      if (response.status === 403) storage.query("DELETE FROM my_tables WHERE table_id = ?", row.table_id);
      if (!response.ok) return null;
      const { id, name, tz } = (await response.json()) as TableDetail;
      return { id, name, tz, joinedAt: row.joined_at };
    }),
  );
  return { tables: tables.flatMap((table) => (table.status === "fulfilled" && table.value ? [table.value] : [])) };
}

export async function leaveTables(sql: SqlStorage, tables: SproutServices["tables"], userId: string): Promise<void> {
  for (const { table_id } of sql.exec<{ table_id: string }>("SELECT table_id FROM my_tables").toArray()) {
    const response = await ask({ tables }, table_id, "leave", { userId });
    if (response.status >= 500) throw new Error("A family table did not let the learner leave");
  }
}

export const tableRoutes: RouteHandler = async ({ request, path, method, userId, storage, services, now }) => {
  if (!under(path, base)) return null;

  if (path === base) {
    if (method === "GET") return json(await listTables(storage, services, userId));
    if (method !== "POST") return null;
    const input = await parseBody(request, CreateTableInput);
    const id = crypto.randomUUID();
    return remember(storage, await ask(services, id, "create", { userId, id, input }), now());
  }

  if (path === `${base}/join` && method === "POST") {
    const input = await parseBody(request, JoinTableInput);
    const tableId = input.token.slice(0, input.token.indexOf("."));
    return remember(storage, await ask(services, tableId, "join", { userId, input }), now());
  }

  const [id, action, ...rest] = path.slice(base.length + 1).split("/");
  if (rest.length > 0 || !z.uuid().safeParse(id).success) return null;
  if (!action && method === "GET") return ask(services, id, "detail", { userId });
  if (action === "invite" && method === "POST") return ask(services, id, "invite", { userId });
  if (action === "bites" && method === "POST") {
    const input = await parseBody(request, LockBitesInput);
    return ask(services, id, "bites", { userId, ...input });
  }
  if (action === "completions" && method === "POST") {
    const input = await parseBody(request, CompleteBiteInput);
    return ask(services, id, "complete", { userId, input });
  }
  if (action === "membership" && method === "DELETE") {
    const response = await ask(services, id, "leave", { userId });
    if (response.ok) storage.query("DELETE FROM my_tables WHERE table_id = ?", id);
    return response;
  }
  return null;
};
