import { readStored, writeStored } from "../courseProgress";

// Store times and title IDs only. No media links, subtitles or local files.
export function savedTimes(id: string, userId: string | null): number[] {
  const raw = readStored(userId, "show-lines-" + id);
  return Array.isArray(raw) ? raw.filter((t) => Number.isFinite(t) && t >= 0).slice(0, 500) : [];
}

export function savedTitles(userId: string | null): string[] {
  const raw = readStored(userId, "shows-with-lines");
  return Array.isArray(raw) ? raw.filter((id) => typeof id === "string").slice(0, 500) : [];
}

export function saveTimes(id: string, userId: string | null, times: number[]) {
  writeStored(userId, "show-lines-" + id, times);
  const others = savedTitles(userId).filter((key) => key !== id);
  writeStored(userId, "shows-with-lines", (times.length ? [id, ...others] : others).slice(0, 500));
}
