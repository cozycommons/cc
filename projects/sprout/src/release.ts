import { blobUrl, type ReleaseManifest } from "@cozy/app/release";

export interface PublishedPhrase {
  id: string;
  band?: number;
  canto_trad: string;
  canto_jyutping: string;
  canto_units?: [string, string][];
  mando_trad: string;
  mando_pinyin: string;
  mando_units?: [string, string][];
  english: string;
  note?: string;
  bridge_notes?: ({ canto?: string; mando?: string; kind?: string; note: string } | string)[];
  audio?: { yue?: string; cmn?: string };
  audio_canto_path?: string;
  audio_mando_path?: string;
}

export interface PluginCourseSummary {
  id: string;
  title: string;
  lesson_count: number;
  roadmap_url: string;
}

export interface PublishedPack {
  id: string;
  level: "L1" | "L2" | "L3" | "L4";
  band?: number;
  title: string;
  focus?: string;
  character_hooks?: { char: string; note: string }[];
  license?: string;
  items: PublishedPhrase[];
}

export interface HydratedReleasePack {
  id: string;
  level: "L1" | "L2" | "L3" | "L4";
  band: number;
  title: string;
  focus: string;
  character_hooks: { char: string; note: string }[];
  license: string;
  items: {
    id: string;
    band: number;
    canto_trad: string;
    canto_jyutping: string;
    canto_units: [string, string][];
    mando_trad: string;
    mando_pinyin: string;
    mando_units: [string, string][];
    english: string;
    note?: string;
    bridge_notes?: ({ canto?: string; mando?: string; kind?: string; note: string } | string)[];
    audio_canto_url?: string;
    audio_mando_url?: string;
    in_review: boolean;
    mastered: boolean;
  }[];
  saved_count: number;
  mastered_count: number;
}

export function normalizePluginBase(localPluginUrl: string): string | null {
  const trimmed = localPluginUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function resolvePluginPath(
  rawPath: string | undefined,
  localPluginUrl = "",
): string | undefined {
  if (!rawPath || typeof rawPath !== "string") return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.toString();
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return undefined;
  const base = normalizePluginBase(localPluginUrl);
  return base ? `${base}${trimmed}` : undefined;
}

export function resolveFileUrl(
  manifest: ReleaseManifest,
  relPath: string | undefined,
  localPluginUrl = "",
): string | undefined {
  if (!relPath) return undefined;
  const entry = manifest.files[relPath];
  if (!entry) return undefined;
  if (entry.tier === "r2") return blobUrl(entry.sha256, "app");
  const base = normalizePluginBase(localPluginUrl);
  return base ? `${base}/vault/${entry.sha256}` : undefined;
}

export function extractReleaseCourses(
  manifest: ReleaseManifest,
  localPluginUrl = "",
): PluginCourseSummary[] {
  const rawCourses = manifest.data?.courses;
  if (!Array.isArray(rawCourses)) return [];
  const out: PluginCourseSummary[] = [];
  for (const raw of rawCourses) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    if (typeof c.id !== "string" || typeof c.title !== "string") continue;
    const roadmapPath = typeof c.roadmap_path === "string" ? c.roadmap_path : `/roadmap/${c.id}`;
    const roadmapUrl = resolvePluginPath(roadmapPath, localPluginUrl);
    if (!roadmapUrl) continue;
    const lessonCount =
      typeof c.lesson_count === "number" && Number.isFinite(c.lesson_count) && c.lesson_count >= 0
        ? Math.floor(c.lesson_count)
        : 0;
    out.push({
      id: c.id,
      title: c.title,
      lesson_count: lessonCount,
      roadmap_url: roadmapUrl,
    });
  }
  return out;
}

export function hydrateReleasePacks(
  manifest: ReleaseManifest,
  savedSourceIds: ReadonlySet<string>,
  localPluginUrl = "",
): HydratedReleasePack[] {
  const rawPacks = manifest.data?.packs;
  if (!Array.isArray(rawPacks)) return [];

  const out: HydratedReleasePack[] = [];
  for (const raw of rawPacks) {
    if (!raw || typeof raw !== "object") continue;
    const pack = raw as Partial<PublishedPack>;
    if (
      typeof pack.id !== "string" ||
      typeof pack.title !== "string" ||
      !Array.isArray(pack.items) ||
      (pack.level !== "L1" && pack.level !== "L2" && pack.level !== "L3" && pack.level !== "L4")
    ) {
      continue;
    }
    const band = typeof pack.band === "number" ? pack.band : Number(pack.level.slice(1)) || 1;
    let savedCount = 0;
    const items = pack.items
      .filter((it): it is PublishedPhrase => Boolean(it && typeof it.id === "string" && typeof it.english === "string"))
      .map((it) => {
        const inReview = savedSourceIds.has(it.id);
        if (inReview) savedCount += 1;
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
          audio_canto_url:
            resolveFileUrl(manifest, it.audio?.yue, localPluginUrl) ??
            resolvePluginPath(it.audio_canto_path, localPluginUrl),
          audio_mando_url:
            resolveFileUrl(manifest, it.audio?.cmn, localPluginUrl) ??
            resolvePluginPath(it.audio_mando_path, localPluginUrl),
          in_review: inReview,
          mastered: false,
        };
      });

    out.push({
      id: pack.id,
      level: pack.level,
      band,
      title: pack.title,
      focus: pack.focus ?? "",
      character_hooks: Array.isArray(pack.character_hooks) ? pack.character_hooks : [],
      license: pack.license ?? (manifest.note || "Published release"),
      items,
      saved_count: savedCount,
      mastered_count: 0,
    });
  }
  return out;
}
