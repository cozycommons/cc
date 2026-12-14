import { Buffer } from "node:buffer";
import { z } from "zod";
import { ApiError } from "./schemas";

export const directSqlPath = "/api/sprout/sql";
export const directSqlInput = z.strictObject({
  sql: z.string().min(1).max(8000),
  params: z.array(z.union([z.string(), z.number(), z.null()])).default([]),
  mode: z.enum(["read", "write"]).default("read"),
});

export type DirectSqlInput = z.infer<typeof directSqlInput>;

const readPragma =
  /^PRAGMA\s+(?:table_info|index_list|table_list)(?:\s*\(\s*(?:[\w]+|'(?:[^']|'')*'|"(?:[^"]|"")*")\s*\))?$/i;
const writeStatement =
  /^(?:(?:INSERT|UPDATE|DELETE)\b|CREATE\s+(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b)/i;

export function directStatement({ sql, mode }: DirectSqlInput): string {
  const statement = sql.trim().replace(/;$/, "").trimEnd();
  if (!statement || /[;\0]/.test(statement)) {
    throw new ApiError(422, "Provide one SQL statement");
  }
  if (mode === "write") {
    if (writeStatement.test(statement)) return statement;
  } else {
    // SQLite permits WITH before mutations; wrapping as a subquery enforces read-only execution.
    if (/^WITH\b/i.test(statement)) return `SELECT * FROM (\n${statement}\n)`;
    if (
      /^(?:EXPLAIN\s+(?:QUERY\s+PLAN\s+)?(?:SELECT|WITH|INSERT|UPDATE|DELETE)|SELECT)\b/i.test(statement) ||
      readPragma.test(statement)
    ) {
      return statement;
    }
  }
  throw new ApiError(422, `SQL statement is unavailable in ${mode} mode`);
}

export function acceptsDirectSql(request: Request): boolean {
  return request.headers.get("X-Commons-App-Caller") === "mcp";
}

const maxResultRows = 500;
const maxResultBytes = 256 * 1024;

export type DirectSqlRunner = (input: DirectSqlInput) => Promise<Record<string, unknown>>;

export function directSqlExecutor(ctx: DurableObjectState): DirectSqlRunner {
  const { storage } = ctx;
  return async (input: DirectSqlInput) => {
    const statement = directStatement(input);
    function execute() {
      const cursor = storage.sql.exec(statement, ...input.params);
      const rows: Record<string, unknown>[] = [];
      let resultBytes = 0;
      let truncated = false;
      for (const row of cursor) {
        if (truncated || rows.length >= maxResultRows) {
          truncated = true;
          if (input.mode === "read") break;
          continue;
        }
        const formatted = Object.fromEntries(
          Object.entries(row).map(([key, value]) => [
            key,
            value instanceof ArrayBuffer
              ? { base64: Buffer.from(value).toString("base64") }
              : value,
          ]),
        );
        const rowBytes = Buffer.byteLength(JSON.stringify(formatted));
        if (rows.length > 0 && resultBytes + rowBytes > maxResultBytes) {
          truncated = true;
          if (input.mode === "read") break;
          continue;
        }
        rows.push(formatted);
        resultBytes += rowBytes;
      }
      return {
        rows,
        truncated,
        rows_read: cursor.rowsRead,
        rows_written: cursor.rowsWritten,
      };
    }

    function run<T>(callback: () => T): T {
      try {
        return callback();
      } catch {
        throw new ApiError(
          422,
          "SQL could not be executed. Check the statement and bound parameters.",
        );
      }
    }

    if (input.mode === "read") {
      const { rows, truncated } = run(execute);
      return { mode: "read", rows, row_count: rows.length, truncated };
    }

    const outcome = await ctx.blockConcurrencyWhile(async () => {
      try {
        const bookmark = await storage.getCurrentBookmark();
        const result = run(() => storage.transactionSync(execute));
        return { result: { mode: "write", bookmark, ...result } };
      } catch (error) {
        return { error };
      }
    });
    if ("error" in outcome) throw outcome.error;
    return outcome.result;
  };
}
