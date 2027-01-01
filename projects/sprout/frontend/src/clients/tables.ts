import type {
  CompleteBiteInput,
  CreateTableInput,
  JoinTableInput,
  TableDetail,
  TableInvite,
  TableSummary,
} from "../../../src/contracts/table.ts";
import { api } from "../api";

const base = "/api/sprout/tables";
const table = (id: string) => `${base}/${encodeURIComponent(id)}`;

export const tablesApi = {
  list: () => api<{ tables: TableSummary[] }>(base),
  create: (input: CreateTableInput) => api<TableDetail>(base, { method: "POST", body: JSON.stringify(input) }),
  get: (id: string) => api<TableDetail>(table(id)),
  join: (input: JoinTableInput) => api<TableDetail>(`${base}/join`, { method: "POST", body: JSON.stringify(input) }),
  invite: (id: string) => api<TableInvite>(`${table(id)}/invite`, { method: "POST" }),
  complete: (id: string, input: CompleteBiteInput) =>
    api<TableDetail>(`${table(id)}/completions`, { method: "POST", body: JSON.stringify(input) }),
  leave: (id: string) => api<{ left: boolean }>(`${table(id)}/membership`, { method: "DELETE" }),
};
