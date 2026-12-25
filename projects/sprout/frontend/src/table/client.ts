import type { TableBiteSlot, TableDetail } from "../../../src/contracts/table.ts";
import { api } from "../api";

export const lockBites = (tableId: string, day: string, bites: TableBiteSlot[]) =>
  api<TableDetail>(`/api/sprout/tables/${encodeURIComponent(tableId)}/bites`, {
    method: "POST",
    body: JSON.stringify({ day, bites }),
  });
