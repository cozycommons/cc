import { z } from "zod";
import { TableBiteSlot, TableDay } from "../../../src/contracts/table.ts";
import { Lane, type LaneType } from "../../../src/contracts/watch.ts";

const SoloDay = z.object({
  lane: Lane,
  day: TableDay,
  bites: z.array(TableBiteSlot).length(3),
  done: z.record(z.string(), z.number().nullable()),
});
export type SoloDay = z.infer<typeof SoloDay>;

const soloKey = (userId: string | null, lane: LaneType) => `sprout:${userId}:bites:${lane}`;

export function soloDay(now = new Date()): string {
  const part = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${part(now.getMonth() + 1)}-${part(now.getDate())}`;
}

export function loadSolo(userId: string | null, lane: LaneType, day: string): SoloDay | null {
  try {
    const saved = SoloDay.safeParse(JSON.parse(window.localStorage.getItem(soloKey(userId, lane)) ?? "null"));
    return saved.success && saved.data.day === day ? saved.data : null;
  } catch {
    return null;
  }
}

export function saveSolo(userId: string | null, solo: SoloDay): void {
  try {
    window.localStorage.setItem(soloKey(userId, solo.lane), JSON.stringify(solo));
  } catch {
    return;
  }
}
