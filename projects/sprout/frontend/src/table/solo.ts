import { z } from "zod";
import { TableBiteSlot, TableDay } from "../../../src/contracts/table.ts";
import { Lane, type LaneType } from "../../../src/contracts/watch.ts";
import { api } from "../api";
import { learnerStorage } from "../learnerStorage";
import { within } from "../steady";

const SoloDay = z.object({
  lane: Lane,
  day: TableDay,
  bites: z.array(TableBiteSlot).min(1).max(3),
  done: z.record(z.string(), z.number().nullable()),
  /** The account has these bites, so every device shows them. */
  locked: z.boolean().default(false),
});
export type SoloDay = z.infer<typeof SoloDay>;

const soloKey = (userId: string | null, lane: LaneType) => `sprout:${userId}:bites:${lane}`;

export function soloDay(now = new Date()): string {
  const part = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${part(now.getMonth() + 1)}-${part(now.getDate())}`;
}

export function loadSolo(userId: string | null, lane: LaneType, day: string): SoloDay | null {
  try {
    const saved = SoloDay.safeParse(JSON.parse(learnerStorage.getItem(soloKey(userId, lane)) ?? "null"));
    return saved.success && saved.data.day === day ? saved.data : null;
  } catch {
    return null;
  }
}

export function saveSolo(userId: string | null, solo: SoloDay): void {
  try {
    learnerStorage.setItem(soloKey(userId, solo.lane), JSON.stringify(solo));
  } catch {
    return;
  }
}

const LOCK_MS = 4_000;

/** Resolves with the account's bites for the day, which another device may have picked first. */
export const lockSolo = ({ lane, day, bites }: SoloDay) =>
  within(LOCK_MS, null, (signal) =>
    api<{ bites: unknown }>("/api/sprout/bites/day", { method: "POST", body: JSON.stringify({ lane, day, bites }), signal })).then((kept) => SoloDay.shape.bites.parse(kept.bites));

export function withLocked(solo: SoloDay, bites: TableBiteSlot[]): SoloDay {
  const same = ([slot]: [string, unknown]) =>
    bites.find((bite) => bite.slot === Number(slot))?.biteId === solo.bites.find((bite) => bite.slot === Number(slot))?.biteId;
  return { ...solo, bites, locked: true, done: Object.fromEntries(Object.entries(solo.done).filter(same)) };
}
