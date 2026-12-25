import { libraryTitle } from "../fridgeData";

const MEDIA_EXT_RE = /\.(?:mp4|m4v|mov|mkv|webm|avi|mp3|m4a|wav|ogg|flac|pdf|vtt|srt|json|html?|jpe?g|png|webp|zip)$/i;
const PATH_PREFIX_RE = /^(?:[a-z]:[\\/]|[\\/]|[\w.-]+[\\/])/i;
const HEX_HASH_RE = /^[0-9a-f]{8,}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL_LABEL_RE = /^sprout-[a-z0-9-]+$/i;
const KNOWN_INTERNAL_LABELS = new Set([
  "course-layout",
  "sprout-catalog",
  "sprout-catalog-v2",
  "sprout-lessons",
  "sprout-pdfs",
  "sprout-extra-videos",
  "sprout-videos",
  "sprout-movies-tv",
  "sprout-show-units",
  "sprout-watch-feed",
  "sprout-dict",
  "sprout-packs",
  "sprout-corpus",
]);

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "";
}

export function isHiddenMediaPath(path: string): boolean {
  const leaf = path.split(/[\\/]/).at(-1)?.trim() ?? "";
  if (!leaf || leaf.startsWith(".")) return true;
  const stem = leaf.replace(MEDIA_EXT_RE, "").trim();
  if (!stem) return true;
  const compact = stem.replace(/[-_\s]+/g, "");
  return HEX_HASH_RE.test(compact) || UUID_RE.test(stem);
}

export function cleanMediaFileName(path: string, fallback = "Lesson"): string {
  const leaf = path.split(/[\\/]/).at(-1)?.trim() ?? "";
  const stem = leaf.replace(MEDIA_EXT_RE, "").trim();
  if (!stem || isHiddenMediaPath(leaf)) return fallback;
  const spaced = stem.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return spaced ? capitalize(spaced) : fallback;
}

export function cleanLibraryLabel(label: string, fallback = "Course"): string {
  const trimmed = label.trim();
  if (!trimmed || KNOWN_INTERNAL_LABELS.has(trimmed.toLowerCase())) return fallback;
  const withoutExt = trimmed.replace(MEDIA_EXT_RE, "");
  const cleaned = libraryTitle(withoutExt).replace(/\s+/g, " ").trim();
  if (!cleaned || HEX_HASH_RE.test(cleaned.replace(/\s+/g, "")) || UUID_RE.test(withoutExt)) {
    return fallback;
  }
  return cleaned;
}

export function cleanDisplayTitle(raw: string | undefined | null, fallback: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  if (KNOWN_INTERNAL_LABELS.has(trimmed.toLowerCase())) return fallback;
  if (INTERNAL_LABEL_RE.test(trimmed)) return cleanLibraryLabel(trimmed, fallback);
  if (UUID_RE.test(trimmed) || HEX_HASH_RE.test(trimmed)) return fallback;

  const hasExt = MEDIA_EXT_RE.test(trimmed);
  const hasPath = PATH_PREFIX_RE.test(trimmed) && !/\s\/\s/.test(trimmed) && (hasExt || !trimmed.includes(" "));
  if (hasPath || hasExt) {
    const leaf = hasPath ? (trimmed.split(/[\\/]/).at(-1) ?? trimmed) : trimmed;
    const withoutExt = leaf.replace(MEDIA_EXT_RE, "").trim();
    if (!withoutExt || UUID_RE.test(withoutExt) || HEX_HASH_RE.test(withoutExt.replace(/[-_\s]+/g, ""))) {
      return fallback;
    }
    if (!withoutExt.includes(" ") && /[-_]/.test(withoutExt)) {
      return capitalize(withoutExt.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim());
    }
    return withoutExt.includes(" ") ? withoutExt : capitalize(withoutExt);
  }

  return trimmed;
}

export type ErrorSubject = "video" | "lesson" | "pdf" | "courses" | "shows";

export const SLOW_MEDIA_NOTICE =
  "This is taking too long. Check that the computer that keeps your Fridge is on, then try again.";

export function friendlyMediaError(err: unknown, subject: ErrorSubject = "video"): string {
  const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
  if (code === "cache_full") {
    return "Your Fridge is busy with other videos right now. Try again in a few minutes.";
  }
  if (code === "too_large") {
    return "This video is too large to play here.";
  }
  switch (subject) {
    case "video":
      return "This video did not open. Try again in a moment.";
    case "lesson":
      return "This lesson did not open. Try again in a moment.";
    case "pdf":
      return "This guide did not open. Try again in a moment.";
    case "courses":
      return "Your courses did not open. Check that the computer that keeps your Fridge is on, then try again.";
    case "shows":
      return "Your shows did not open. Check that the computer that keeps your Fridge is on, then try again.";
  }
}

export function formatTimeClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}
