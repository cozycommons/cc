import type { TableBiteSlot, TableDetail } from "../../../src/contracts/table.ts";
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
