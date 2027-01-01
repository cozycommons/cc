import type { SeenBiteInput, TableBiteSlot, TableDetail } from "../../../src/contracts/table.ts";
import { api } from "../api";
import { within } from "../steady";

const LOCK_MS = 10_000;

export const lockBites = (tableId: string, day: string, bites: TableBiteSlot[]) =>
  within(LOCK_MS, null, (signal) =>
    api<TableDetail>(`/api/sprout/tables/${encodeURIComponent(tableId)}/bites`, {
      method: "POST",
      body: JSON.stringify({ day, bites }),
      signal,
    }),
  );

export const recordBite = (seen: SeenBiteInput) =>
  api<unknown>("/api/sprout/bites/seen", { method: "POST", body: JSON.stringify(seen) });
