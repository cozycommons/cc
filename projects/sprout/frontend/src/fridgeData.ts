import { fridgeApi, type FridgeLibraryItem, type FridgeTicket, type Lane, type PhrasePack } from "./api";
import type {
  CatalogCourse,
  CatalogDrill,
  CatalogLesson,
  CatalogPdf,
  CatalogVideo,
  SproutFridgeCatalog,
} from "./roadmapModel";
import { within } from "./steady";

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

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const MAX_MEMBER_PATH_LEN = 1024;
const MAX_TICKET_REFRESHES = 3;
const MAX_WARM_ATTEMPTS = 2;
const FILE_MS = 60_000;
const CATALOG_MS = 45_000;
const ATTEMPT_MS = 12_000;

const ticketCache = new Map<string, FridgeTicket>();
const inFlightTickets = new Map<string, Promise<FridgeTicket>>();
const corpusCache = new Map<string, FridgeCorpusRow[]>();
const catalogCache = new Map<string, { catalog: SproutFridgeCatalog; baseUrl: string }>();
const warmedPacks = new Set<string>();
const warmedCatalogs = new Set<string>();
const prefetchedFiles = new Set<string>();

export function clearFridgeDataCache(): void {
  ticketCache.clear();
  inFlightTickets.clear();
  corpusCache.clear();
  catalogCache.clear();
  warmedPacks.clear();
  warmedCatalogs.clear();
  prefetchedFiles.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function libraryTitle(label: string): string {
  const words = label.replace(/^sprout-/, "").split(/[-_\s]+/).filter(Boolean);
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ") || label;
}

export function isSafeFridgeBaseUrl(baseUrl: unknown): baseUrl is string {
  if (typeof baseUrl !== "string") return false;
  const trimmed = baseUrl.trim();
  if (!trimmed || hasControlChar(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function isSafeFridgeMemberPath(memberPath: unknown): memberPath is string {
  if (typeof memberPath !== "string") return false;
  const trimmed = memberPath.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_MEMBER_PATH_LEN ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    hasControlChar(trimmed)
  ) {
    return false;
  }
  return !trimmed.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

export function safeFridgeMemberUrl(baseUrl: string, memberPath: string | undefined): string | undefined {
  if (!isSafeFridgeBaseUrl(baseUrl) || !isSafeFridgeMemberPath(memberPath)) return undefined;
  const parts = memberPath.trim().split("/");
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return normalizedBase + parts.map((seg) => encodeURIComponent(seg)).join("/");
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function peekFridgeTicket(libraryId: string): FridgeTicket | undefined {
  const held = ticketCache.get(libraryId);
  if (held && isSafeFridgeBaseUrl(held.base_url) && Date.parse(held.expires_at) - Date.now() > 60_000) {
    return held;
  }
  return undefined;
}

export async function getFridgeTicket(libraryId: string, forceRefresh = false): Promise<FridgeTicket> {
  if (!forceRefresh) {
    const held = peekFridgeTicket(libraryId);
    if (held) return held;
    const pending = inFlightTickets.get(libraryId);
    if (pending) return pending;
  }
  const request = fridgeApi.ticket(libraryId).then((issued) => {
    if (!isRecord(issued) || !isSafeFridgeBaseUrl(issued.base_url)) {
      throw new Error("Fridge returned an invalid playback ticket.");
    }
    ticketCache.set(libraryId, issued);
    return issued;
  });
  inFlightTickets.set(libraryId, request);
  try {
    return await request;
  } finally {
    if (inFlightTickets.get(libraryId) === request) {
      inFlightTickets.delete(libraryId);
    }
  }
}

export interface FridgeReadOptions {
  maxAttempts?: number;
  /** Time limit for all attempts together, including tickets and thawing. */
  maxMs?: number;
  pollMs?: number;
  onThawing?: () => void;
  signal?: AbortSignal;
}

export function fetchFridgeJson<T>(
  libraryId: string,
  memberPath: string,
  options?: FridgeReadOptions,
): Promise<{ data: T; baseUrl: string }> {
  return within(options?.maxMs ?? FILE_MS, options?.signal, (signal) =>
    readFridgeJson<T>(libraryId, memberPath, { ...options, signal }),
  );
}

async function readFridgeJson<T>(
  libraryId: string,
  memberPath: string,
  options: FridgeReadOptions & { signal: AbortSignal },
): Promise<{ data: T; baseUrl: string }> {
  if (!isSafeFridgeMemberPath(memberPath)) {
    throw new Error(`Invalid Fridge member path: ${memberPath}`);
  }
  const normalizedPath = memberPath.trim();
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 18, 60));
  const pollMs = Math.max(0, options.pollMs ?? 2200);

  let forceTicketRefresh = false;
  let ticketRefreshes = 0;
  let warmed = false;
  let warmAttempts = 0;
  let lastError: string | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const ticket = await getFridgeTicket(libraryId, forceTicketRefresh);
    forceTicketRefresh = false;
    const url = safeFridgeMemberUrl(ticket.base_url, normalizedPath);
    if (!url) throw new Error(`Invalid Fridge member path: ${normalizedPath}`);

    let resp: Response;
    let body = "";
    try {
      [resp, body] = await within(ATTEMPT_MS, options.signal, async (signal): Promise<[Response, string]> => {
        const response = await fetch(url, { mode: "cors", credentials: "omit", signal });
        return [response, response.ok ? await response.text() : ""];
      });
    } catch (err) {
      if (options.signal.aborted) throw err;
      lastError = err instanceof Error ? err.message : "Network error while reading Fridge";
      options.onThawing?.();
      if (!warmed && warmAttempts < MAX_WARM_ATTEMPTS) {
        warmAttempts += 1;
        const ok = await fridgeApi.warm(libraryId, [normalizedPath]).then(
          () => true,
          () => false,
        );
        if (ok) warmed = true;
      }
      if (attempt < maxAttempts - 1) {
        await sleepWithAbort(pollMs, options.signal);
      }
      continue;
    }

    if (resp.ok) {
      let data: unknown;
      try {
        data = JSON.parse(body);
      } catch {
        throw new Error(`Malformed JSON in ${normalizedPath} from Fridge`);
      }
      return { data: data as T, baseUrl: ticket.base_url };
    }

    if (
      (resp.status === 410 || resp.status === 401 || resp.status === 403) &&
      ticketRefreshes < MAX_TICKET_REFRESHES &&
      attempt < maxAttempts - 1
    ) {
      ticketRefreshes += 1;
      forceTicketRefresh = true;
      lastError = `Fridge ticket expired (${resp.status}) while loading ${normalizedPath}`;
      continue;
    }

    if (resp.status === 503 || resp.status === 502 || resp.status === 504 || resp.status === 409) {
      lastError = `Fridge returned ${resp.status} while thawing ${normalizedPath}`;
      options.onThawing?.();
      if (!warmed && warmAttempts < MAX_WARM_ATTEMPTS) {
        warmAttempts += 1;
        const ok = await fridgeApi.warm(libraryId, [normalizedPath]).then(
          () => true,
          () => false,
        );
        if (ok) warmed = true;
      }
      if (attempt < maxAttempts - 1) {
        await sleepWithAbort(pollMs, options.signal);
      }
      continue;
    }

    throw new Error(`Could not load ${normalizedPath} from Fridge (${resp.status})`);
  }

  throw new Error(lastError || `Timed out thawing ${normalizedPath} from Fridge.`);
}

export async function fetchOptionalFridgeJson(
  libraryId: string,
  memberPath: string,
  options?: Pick<FridgeReadOptions, "maxAttempts" | "maxMs" | "signal">,
): Promise<unknown> {
  const missing = new AbortController();
  const signal = options?.signal ? AbortSignal.any([options.signal, missing.signal]) : missing.signal;
  const file = fetchFridgeJson<unknown>(libraryId, memberPath, { ...options, signal }).then(
    ({ data }) => data,
    (error: unknown) => {
      if (missing.signal.aborted || (error instanceof Error && error.message.endsWith("(404)"))) return null;
      throw error;
    },
  );
  void fridgeApi.members(libraryId, memberPath.slice(0, -1)).then(({ members }) => {
    if (!members.some((member) => member.path === memberPath)) missing.abort();
  }).catch(() => undefined);
  return file;
}

export async function prefetchFridgeFiles(libraryId: string, paths: readonly string[]): Promise<void> {
  const key = (path: string) => `${libraryId}/${path}`;
  const fresh = paths.filter((path) => isSafeFridgeMemberPath(path) && !prefetchedFiles.has(key(path)));
  if (fresh.length === 0) return;
  for (const path of fresh) prefetchedFiles.add(key(path));
  await fridgeApi.warm(libraryId, fresh).catch(() => {
    for (const path of fresh) prefetchedFiles.delete(key(path));
  });
}

export function warmFridgeCatalog(libraryId: string): void {
  if (!libraryId || warmedCatalogs.has(libraryId)) return;
  warmedCatalogs.add(libraryId);
  void fridgeApi.warm(libraryId, ["catalog.json"]).catch(() => {
    warmedCatalogs.delete(libraryId);
  });
}

function normalizeCatalogVideo(raw: unknown): CatalogVideo | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const fridgePath = typeof raw.fridgePath === "string" ? raw.fridgePath.trim() : "";
  return {
    id: raw.id.trim(),
    mediaId: typeof raw.mediaId === "string" ? raw.mediaId : "",
    title: typeof raw.title === "string" ? raw.title : "",
    seconds: typeof raw.seconds === "number" && Number.isFinite(raw.seconds) && raw.seconds >= 0 ? raw.seconds : 0,
    bytes: typeof raw.bytes === "number" && Number.isFinite(raw.bytes) && raw.bytes >= 0 ? raw.bytes : 0,
    fridgePath,
    ...(typeof raw.fridgeLabel === "string" && raw.fridgeLabel.trim() ? { fridgeLabel: raw.fridgeLabel.trim() } : {}),
    thumbPath: typeof raw.thumbPath === "string" ? raw.thumbPath.trim() : "",
  };
}

function normalizeCatalogPdf(raw: unknown): CatalogPdf | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.title !== "string" || !raw.title.trim()) return null;
  const fridgePath = typeof raw.fridgePath === "string" ? raw.fridgePath.trim() : "";
  return {
    id: raw.id.trim(),
    title: raw.title.trim(),
    kind: typeof raw.kind === "string" ? raw.kind : undefined,
    pages: typeof raw.pages === "number" && Number.isFinite(raw.pages) && raw.pages > 0 ? Math.floor(raw.pages) : undefined,
    bytes: typeof raw.bytes === "number" && Number.isFinite(raw.bytes) && raw.bytes >= 0 ? raw.bytes : 0,
    fridgePath,
  };
}

function normalizeCatalogDrill(raw: unknown): CatalogDrill | null {
  if (!isRecord(raw) || (raw.kind !== "listen" && raw.kind !== "say" && raw.kind !== "write")) return null;
  if (typeof raw.fridgeLabel !== "string" || !raw.fridgeLabel.trim() || !isSafeFridgeMemberPath(raw.fridgePath)) return null;
  return {
    kind: raw.kind,
    fridgeLabel: raw.fridgeLabel.trim(),
    fridgePath: raw.fridgePath.trim(),
    items: typeof raw.items === "number" && Number.isInteger(raw.items) && raw.items > 0 ? raw.items : 0,
  };
}

function normalizeCatalogLesson(raw: unknown, index: number): CatalogLesson | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.title !== "string" || !raw.title.trim()) return null;
  const videos = Array.isArray(raw.videos)
    ? raw.videos.map(normalizeCatalogVideo).filter((v): v is CatalogVideo => v !== null)
    : [];
  const pdfs = Array.isArray(raw.pdfs)
    ? raw.pdfs.map(normalizeCatalogPdf).filter((p): p is CatalogPdf => p !== null)
    : [];
  const notes = Array.isArray(raw.notes)
    ? raw.notes.filter((note): note is string => typeof note === "string" && note.trim() !== "").map((note) => note.trim())
    : [];
  const drill = normalizeCatalogDrill(raw.drill);
  return {
    id: raw.id.trim(),
    title: raw.title.trim(),
    order: typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : index,
    unit: typeof raw.unit === "number" && Number.isFinite(raw.unit) ? raw.unit : raw.unit === null ? null : undefined,
    unitTitle: typeof raw.unitTitle === "string" ? raw.unitTitle : undefined,
    week: typeof raw.week === "number" && Number.isFinite(raw.week) ? raw.week : raw.week === null ? null : undefined,
    sourceModule: typeof raw.sourceModule === "string" && raw.sourceModule.trim() ? raw.sourceModule.trim() : undefined,
    available: typeof raw.available === "boolean" ? raw.available : true,
    videos,
    pdfs,
    ...(notes.length > 0 ? { notes } : {}),
    ...(drill ? { drill } : {}),
  };
}

export function parseFridgeCatalog(raw: unknown): SproutFridgeCatalog {
  if (!isRecord(raw) || !Array.isArray(raw.courses)) {
    throw new Error("Malformed Sprout catalog.json: expected an object with a courses array.");
  }
  const version = typeof raw.version === "number" && Number.isFinite(raw.version) ? raw.version : 1;
  const courses: CatalogCourse[] = [];
  for (let i = 0; i < raw.courses.length; i++) {
    const entry = raw.courses[i];
    if (!isRecord(entry)) continue;
    if (
      typeof entry.id !== "string" ||
      !entry.id.trim() ||
      typeof entry.title !== "string" ||
      !entry.title.trim() ||
      typeof entry.fridgeLabel !== "string" ||
      !entry.fridgeLabel.trim() ||
      !Array.isArray(entry.lessons)
    ) {
      continue;
    }
    const lessons = entry.lessons
      .map((lesson, idx) => normalizeCatalogLesson(lesson, idx))
      .filter((l): l is CatalogLesson => l !== null);
    courses.push({
      id: entry.id.trim(),
      rank: typeof entry.rank === "number" && Number.isFinite(entry.rank) ? entry.rank : i,
      title: entry.title.trim(),
      fridgeLabel: entry.fridgeLabel.trim(),
      pdfLabel: typeof entry.pdfLabel === "string" && entry.pdfLabel.trim() ? entry.pdfLabel.trim() : undefined,
      lessons,
    });
  }
  if (raw.courses.length > 0 && courses.length === 0) {
    throw new Error("Malformed Sprout catalog.json: no valid courses found.");
  }
  return { version, courses };
}

export async function loadFridgeCatalog(
  libraryId: string,
  options?: FridgeReadOptions & { forceRefresh?: boolean },
): Promise<{ catalog: SproutFridgeCatalog; baseUrl: string }> {
  if (!options?.forceRefresh) {
    const cached = catalogCache.get(libraryId);
    if (cached) return cached;
  }
  const { data, baseUrl } = await fetchFridgeJson<unknown>(libraryId, "catalog.json", {
    maxAttempts: options?.maxAttempts ?? 20,
    maxMs: options?.maxMs ?? CATALOG_MS,
    pollMs: options?.pollMs ?? 2500,
    onThawing: options?.onThawing,
    signal: options?.signal,
  });
  const catalog = parseFridgeCatalog(data);
  const entry = { catalog, baseUrl };
  catalogCache.set(libraryId, entry);
  return entry;
}

export interface LoadedFridgePacks {
  packs: PhrasePack[];
  audioPathsByPack: Map<string, string[]>;
}

function normalizeUnits(raw: unknown): [string, string][] {
  if (!Array.isArray(raw)) return [];
  const out: [string, string][] = [];
  for (const pair of raw) {
    if (Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === "string" && typeof pair[1] === "string") {
      out.push([pair[0], pair[1]]);
    }
  }
  return out;
}

function normalizeCharacterHooks(raw: unknown): { char: string; note: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { char: string; note: string }[] = [];
  for (const entry of raw) {
    if (isRecord(entry) && typeof entry.char === "string" && typeof entry.note === "string") {
      out.push({ char: entry.char, note: entry.note });
    }
  }
  return out;
}

export async function loadFridgePacks(
  packsLib: FridgeLibraryItem,
  savedSourceIds: ReadonlySet<string>,
  options?: FridgeReadOptions,
): Promise<LoadedFridgePacks> {
  const { data, baseUrl } = await fetchFridgeJson<unknown>(
    packsLib.library_id,
    "packs.json",
    options,
  );
  if (!isRecord(data) || !Array.isArray(data.packs)) {
    throw new Error("Malformed Fridge packs.json: expected an object with a packs array.");
  }
  const rawPacks = data.packs;
  const packs: PhrasePack[] = [];
  const audioPathsByPack = new Map<string, string[]>();

  for (const raw of rawPacks) {
    if (
      !isRecord(raw) ||
      typeof raw.id !== "string" ||
      !raw.id.trim() ||
      typeof raw.title !== "string" ||
      !raw.title.trim() ||
      !Array.isArray(raw.items) ||
      (raw.level !== "L1" && raw.level !== "L2" && raw.level !== "L3" && raw.level !== "L4")
    ) {
      continue;
    }
    const band = typeof raw.band === "number" && Number.isFinite(raw.band) ? raw.band : Number(raw.level.slice(1)) || 1;
    let savedCount = 0;
    const relPaths: string[] = [];

    const items = raw.items
      .filter((it): it is Record<string, unknown> => isRecord(it) && typeof it.id === "string" && Boolean(it.id.trim()) && typeof it.english === "string")
      .map((it) => {
        const id = String(it.id).trim();
        const inReview = savedSourceIds.has(id);
        if (inReview) savedCount += 1;
        const rawCantoPath = typeof it.audio_canto_path === "string" ? it.audio_canto_path : undefined;
        const rawMandoPath = typeof it.audio_mando_path === "string" ? it.audio_mando_path : undefined;
        const cantoUrl = safeFridgeMemberUrl(baseUrl, rawCantoPath);
        const mandoUrl = safeFridgeMemberUrl(baseUrl, rawMandoPath);
        if (cantoUrl && rawCantoPath) relPaths.push(rawCantoPath.trim());
        if (mandoUrl && rawMandoPath) relPaths.push(rawMandoPath.trim());
        return {
          id,
          band: typeof it.band === "number" && Number.isFinite(it.band) ? it.band : band,
          canto_trad: typeof it.canto_trad === "string" ? it.canto_trad : "",
          canto_jyutping: typeof it.canto_jyutping === "string" ? it.canto_jyutping : "",
          canto_units: normalizeUnits(it.canto_units),
          mando_trad: typeof it.mando_trad === "string" ? it.mando_trad : "",
          mando_pinyin: typeof it.mando_pinyin === "string" ? it.mando_pinyin : "",
          mando_units: normalizeUnits(it.mando_units),
          english: String(it.english),
          note: typeof it.note === "string" ? it.note : undefined,
          bridge_notes: Array.isArray(it.bridge_notes) ? (it.bridge_notes as PhrasePack["items"][number]["bridge_notes"]) : undefined,
          audio_canto_url: cantoUrl,
          audio_mando_url: mandoUrl,
          in_review: inReview,
          mastered: false,
        };
      });

    if (items.length > 0) {
      const packId = raw.id.trim();
      packs.push({
        id: packId,
        level: raw.level,
        band,
        title: raw.title.trim(),
        focus: typeof raw.focus === "string" ? raw.focus : "",
        character_hooks: normalizeCharacterHooks(raw.character_hooks),
        license: typeof raw.license === "string" && raw.license.trim() ? raw.license.trim() : "Private Fridge library",
        items,
        saved_count: savedCount,
        mastered_count: 0,
      });
      audioPathsByPack.set(packId, Array.from(new Set(relPaths)));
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
  options?: FridgeReadOptions,
): Promise<FridgeCorpusRow[]> {
  const cacheKey = `${corpusLib.library_id}:${lane}`;
  const cached = corpusCache.get(cacheKey);
  if (cached) return cached;

  const { data } = await fetchFridgeJson<unknown>(
    corpusLib.library_id,
    `${lane}.json`,
    options,
  );
  if (!Array.isArray(data)) {
    throw new Error(`Malformed Fridge ${lane}.json: expected an array.`);
  }
  const rows: FridgeCorpusRow[] = [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.t !== "string") continue;
    rows.push({
      id: typeof entry.id === "string" ? entry.id : "",
      b: typeof entry.b === "number" && Number.isFinite(entry.b) ? entry.b : 2,
      t: entry.t,
      r: typeof entry.r === "string" ? entry.r : "",
      e: typeof entry.e === "string" ? entry.e : "",
      s: typeof entry.s === "string" ? entry.s : "fridge",
    });
  }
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
  if (!needle || limit <= 0) return [];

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
