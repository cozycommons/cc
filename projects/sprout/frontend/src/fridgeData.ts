import { fridgeApi, type FridgeLibraryItem, type FridgeTicket, type Lane, type PhrasePack } from "./api";

export interface FridgePackItemRaw {
  id: string;
  band?: number;
  canto_trad?: string;
  canto_jyutping?: string;
  canto_units?: [string, string][];
  mando_trad?: string;
  mando_pinyin?: string;
  mando_units?: [string, string][];
  english: string;
  note?: string;
  bridge_notes?: ({ canto?: string; mando?: string; kind?: string; note: string } | string)[];
  audio_canto_path?: string;
  audio_mando_path?: string;
}

export interface FridgePackRaw {
  id: string;
  level: "L1" | "L2" | "L3" | "L4";
  band?: number;
  title: string;
  focus?: string;
  character_hooks?: { char: string; note: string }[];
  license?: string;
  items: FridgePackItemRaw[];
}

export interface FridgePacksPayload {
  version: number;
  packs: FridgePackRaw[];
}

export interface FridgeCorpusRow {
  id: string;
  b: number;
  t: string;
  r: string;
  e: string;
  s: string;
}

export interface FridgeCorpusHit {
  id: string;
  language: Lane;
  band: number;
  text: string;
  reading: string;
  english: string;
  source: string;
}

const ticketCache = new Map<string, FridgeTicket>();
const corpusCache = new Map<string, FridgeCorpusRow[]>();
const warmedPacks = new Set<string>();

export function clearFridgeDataCache(): void {
  ticketCache.clear();
  corpusCache.clear();
  warmedPacks.clear();
}

export function safeFridgeMemberUrl(baseUrl: string, memberPath: string | undefined): string | undefined {
  if (!baseUrl || !memberPath) return undefined;
  const trimmed = memberPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\")) return undefined;
  const parts = trimmed.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return undefined;
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return normalizedBase + parts.map((seg) => encodeURIComponent(seg)).join("/");
}

async function getTicket(libraryId: string): Promise<FridgeTicket> {
  const held = ticketCache.get(libraryId);
  if (held && Date.parse(held.expires_at) - Date.now() > 60_000) {
    return held;
  }
  const issued = await fridgeApi.ticket(libraryId);
  ticketCache.set(libraryId, issued);
  return issued;
}

export async function fetchFridgeJson<T>(
  libraryId: string,
  memberPath: string,
  options?: {
    maxAttempts?: number;
    pollMs?: number;
    onThawing?: () => void;
    signal?: AbortSignal;
  },
): Promise<{ data: T; baseUrl: string }> {
  const maxAttempts = options?.maxAttempts ?? 12;
  const pollMs = options?.pollMs ?? 2000;
  const ticket = await getTicket(libraryId);
  const url = safeFridgeMemberUrl(ticket.base_url, memberPath);
  if (!url) throw new Error(`Invalid Fridge member path: ${memberPath}`);

  let warmed = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options?.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const resp = await fetch(url, {
      mode: "cors",
      credentials: "omit",
      signal: options?.signal,
    });
    if (resp.ok) {
      const data = (await resp.json()) as T;
      return { data, baseUrl: ticket.base_url };
    }
    if (resp.status === 503) {
      options?.onThawing?.();
      if (!warmed) {
        warmed = true;
        await fridgeApi.warm(libraryId, [memberPath]).catch(() => undefined);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    throw new Error(`Could not load ${memberPath} from Fridge (${resp.status})`);
  }
  throw new Error(`Timed out thawing ${memberPath} from Fridge.`);
}

export interface LoadedFridgePacks {
  packs: PhrasePack[];
  audioPathsByPack: Map<string, string[]>;
}

export async function loadFridgePacks(
  packsLib: FridgeLibraryItem,
  savedSourceIds: ReadonlySet<string>,
  options?: { maxAttempts?: number; pollMs?: number; onThawing?: () => void },
): Promise<LoadedFridgePacks> {
  const { data, baseUrl } = await fetchFridgeJson<FridgePacksPayload>(
    packsLib.library_id,
    "packs.json",
    options,
  );
  const rawPacks = Array.isArray(data?.packs) ? data.packs : [];
  const packs: PhrasePack[] = [];
  const audioPathsByPack = new Map<string, string[]>();

  for (const raw of rawPacks) {
    if (
      !raw ||
      typeof raw.id !== "string" ||
      typeof raw.title !== "string" ||
      !Array.isArray(raw.items) ||
      (raw.level !== "L1" && raw.level !== "L2" && raw.level !== "L3" && raw.level !== "L4")
    ) {
      continue;
    }
    const band = typeof raw.band === "number" ? raw.band : Number(raw.level.slice(1)) || 1;
    let savedCount = 0;
    const relPaths: string[] = [];

    const items = raw.items
      .filter((it): it is FridgePackItemRaw => Boolean(it && typeof it.id === "string" && typeof it.english === "string"))
      .map((it) => {
        const inReview = savedSourceIds.has(it.id);
        if (inReview) savedCount += 1;
        const cantoUrl = safeFridgeMemberUrl(baseUrl, it.audio_canto_path);
        const mandoUrl = safeFridgeMemberUrl(baseUrl, it.audio_mando_path);
        if (cantoUrl && it.audio_canto_path) relPaths.push(it.audio_canto_path.trim());
        if (mandoUrl && it.audio_mando_path) relPaths.push(it.audio_mando_path.trim());
        return {
          id: it.id,
          band: it.band ?? band,
          canto_trad: it.canto_trad ?? "",
          canto_jyutping: it.canto_jyutping ?? "",
          canto_units: Array.isArray(it.canto_units) ? it.canto_units : [],
          mando_trad: it.mando_trad ?? "",
          mando_pinyin: it.mando_pinyin ?? "",
          mando_units: Array.isArray(it.mando_units) ? it.mando_units : [],
          english: it.english,
          note: it.note,
          bridge_notes: it.bridge_notes,
          audio_canto_url: cantoUrl,
          audio_mando_url: mandoUrl,
          in_review: inReview,
          mastered: false,
        };
      });

    if (items.length > 0) {
      packs.push({
        id: raw.id,
        level: raw.level,
        band,
        title: raw.title,
        focus: raw.focus ?? "",
        character_hooks: Array.isArray(raw.character_hooks) ? raw.character_hooks : [],
        license: raw.license ?? "Private Fridge library",
        items,
        saved_count: savedCount,
        mastered_count: 0,
      });
      audioPathsByPack.set(raw.id, Array.from(new Set(relPaths)));
    }
  }

  return { packs, audioPathsByPack };
}

export function warmFridgePackAudio(
  libraryId: string,
  packId: string,
  audioPathsByPack: Map<string, string[]>,
): void {
  const key = `${libraryId}:${packId}`;
  if (warmedPacks.has(key)) return;
  const paths = audioPathsByPack.get(packId);
  if (!paths || paths.length === 0) return;
  warmedPacks.add(key);
  void fridgeApi.warm(libraryId, paths.slice(0, 40)).catch(() => {
    warmedPacks.delete(key);
  });
}

export async function loadFridgeCorpusLane(
  corpusLib: FridgeLibraryItem,
  lane: Lane,
  options?: { maxAttempts?: number; pollMs?: number; onThawing?: () => void; signal?: AbortSignal },
): Promise<FridgeCorpusRow[]> {
  const cacheKey = `${corpusLib.library_id}:${lane}`;
  const cached = corpusCache.get(cacheKey);
  if (cached) return cached;

  const { data } = await fetchFridgeJson<FridgeCorpusRow[]>(
    corpusLib.library_id,
    `${lane}.json`,
    options,
  );
  const rows = Array.isArray(data) ? data : [];
  corpusCache.set(cacheKey, rows);
  return rows;
}

export function searchFridgeCorpus(
  rows: FridgeCorpusRow[],
  lane: Lane,
  query: string,
  limit = 20,
): FridgeCorpusHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];

  const exact: FridgeCorpusHit[] = [];
  const rest: FridgeCorpusHit[] = [];

  for (const row of rows) {
    if (!row || typeof row.t !== "string") continue;
    const tLow = row.t.toLowerCase();
    const rLow = (row.r || "").toLowerCase();
    const eLow = (row.e || "").toLowerCase();
    if (!tLow.includes(needle) && !rLow.includes(needle) && !eLow.includes(needle)) {
      continue;
    }
    const hit: FridgeCorpusHit = {
      id: row.id,
      language: lane,
      band: Number.isFinite(row.b) ? row.b : 2,
      text: row.t,
      reading: row.r || "",
      english: row.e || "",
      source: row.s || "fridge",
    };
    if (tLow.includes(needle)) {
      exact.push(hit);
    } else {
      rest.push(hit);
    }
    if (exact.length >= limit * 2 && rest.length >= limit) break;
  }

  exact.sort((a, b) => a.band - b.band || a.text.length - b.text.length);
  rest.sort((a, b) => a.band - b.band || a.text.length - b.text.length);
  return [...exact, ...rest].slice(0, limit);
}
