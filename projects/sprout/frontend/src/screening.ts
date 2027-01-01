import { fetchFridgeJson } from "./fridgeData";

export interface ScreeningEntry {
  id: string;
  title: string;
  group: string;
  kind: "Movie" | "TV" | "Other";
  file?: string;
  transcript?: string;
}

const lists = new Map<string, Promise<ScreeningEntry[]>>();

function validEntry(value: unknown): value is ScreeningEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && /^[\w-]{10,150}$/.test(row.id)
    && typeof row.title === "string" && typeof row.group === "string"
    && (row.kind === "Movie" || row.kind === "TV" || row.kind === "Other")
    && (row.file === undefined || (typeof row.file === "string" && /^[\w-]+\.mp4$/i.test(row.file)));
}

export function loadScreening(libraryId: string): Promise<ScreeningEntry[]> {
  const held = lists.get(libraryId);
  if (held) return held;
  const loading = fetchFridgeJson<unknown>(libraryId, "screening.json").then(({ data }) => {
    if (!Array.isArray(data) || !data.every(validEntry)) throw new Error("The show list is not readable");
    // A missing or malformed optional track must not take down the video library.
    return data.map(({ transcript, ...item }) =>
      typeof transcript === "string" && /^[\w-]+\.json$/i.test(transcript) ? { ...item, transcript } : item);
  });
  lists.set(libraryId, loading);
  loading.catch(() => lists.delete(libraryId));
  return loading;
}

export function clearScreening(): void {
  lists.clear();
}
