import { z } from "zod";
import { ApiError } from "../schemas";
import { json, type SproutStorage } from "../storage";

export type ObjectNamespace = { getByName(name: string): Pick<Fetcher, "fetch"> };

/** Copies family tables from their old objects if that has not happened yet. */
export interface OpenTables {
  /** Call it before reading or writing the table. It throws when the old object cannot answer. */
  one(tableId: string): Promise<void>;
  /** The learner's tables that could not be copied before. One that fails again is left out, and stays for next time. */
  pending(): Promise<void>;
}

export interface RouteContext {
  request: Request;
  url: URL;
  path: string;
  method: string;
  userId: string;
  storage: SproutStorage;
  openTables: OpenTables;
  now: () => number;
}

export type RouteHandler = (ctx: RouteContext) => Promise<Response | null>;

export async function parseBody<T extends z.ZodType>(request: Request, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new ApiError(400, "Invalid JSON request body");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ApiError(422, first ? `${first.path.join(".") || "input"}: ${first.message}` : "Validation error");
  }
  return parsed.data;
}

export function parseJson<T>(schema: z.ZodType<T>, raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

export function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

export function notImplemented(): Response {
  return json({ detail: "not_implemented" }, 501);
}
