import type { LaneType } from "../../../src/contracts/watch.ts";

export type VideoPlatform = "tiktok" | "youtube-shorts" | "youtube";

export interface ParsedVideoUrl {
  url: string;
  platform: VideoPlatform;
  videoId: string;
  suggestedCreator: string;
}

export type UrlParseResult =
  | { ok: true; value: ParsedVideoUrl }
  | { ok: false; error: string };

export interface QueuedClip {
  id: string;
  url: string;
  platform: VideoPlatform;
  lane: LaneType;
  creator: string;
  kidSafe: boolean;
  addedAt: string;
}

export const MAX_QUEUE_ITEMS = 50;

const KNOWN_HOSTS = new Set([
  "tiktok.com",
  "www.tiktok.com",
  "m.tiktok.com",
  "vm.tiktok.com",
  "vt.tiktok.com",
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
]);

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const TIKTOK_HANDLE = /^@[A-Za-z0-9._-]{1,64}$/;
const TIKTOK_NUMERIC_ID = /^\d{6,30}$/;
const TIKTOK_SHORT_CODE = /^[A-Za-z0-9_-]{4,40}$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function platformLabel(platform: VideoPlatform): string {
  switch (platform) {
    case "tiktok": return "TikTok";
    case "youtube-shorts": return "YouTube Shorts";
    case "youtube": return "YouTube";
  }
}

export function parseVideoUrl(raw: string): UrlParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Paste a TikTok or YouTube link." };
  }
  if (hasControlChars(trimmed) || /\s/.test(trimmed)) {
    return { ok: false, error: "That does not look like a valid link." };
  }

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(candidate)) {
    const slash = candidate.indexOf("/");
    const bareHost = (slash === -1 ? candidate : candidate.slice(0, slash)).toLowerCase();
    if (KNOWN_HOSTS.has(bareHost)) {
      candidate = `https://${candidate}`;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: "Paste a full TikTok or YouTube URL." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Only http(s) TikTok and YouTube links are supported." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Remove credentials from the link and try again." };
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter(Boolean);

  if (host === "vm.tiktok.com" || host === "vt.tiktok.com") {
    const code = segments[0];
    if (code && TIKTOK_SHORT_CODE.test(code)) {
      return {
        ok: true,
        value: {
          url: `https://${host}/${code}/`,
          platform: "tiktok",
          videoId: code,
          suggestedCreator: "",
        },
      };
    }
    return { ok: false, error: "Paste a full TikTok video link (e.g. vm.tiktok.com/ZM...)." };
  }

  if (host === "tiktok.com" || host === "www.tiktok.com" || host === "m.tiktok.com") {
    if (
      segments.length >= 3 &&
      TIKTOK_HANDLE.test(segments[0]) &&
      (segments[1] === "video" || segments[1] === "photo") &&
      TIKTOK_NUMERIC_ID.test(segments[2])
    ) {
      const [handle, kind, videoId] = segments;
      return {
        ok: true,
        value: {
          url: `https://www.tiktok.com/${handle}/${kind}/${videoId}`,
          platform: "tiktok",
          videoId,
          suggestedCreator: handle,
        },
      };
    }
    if (segments.length >= 2 && segments[0] === "t" && TIKTOK_SHORT_CODE.test(segments[1])) {
      return {
        ok: true,
        value: {
          url: `https://www.tiktok.com/t/${segments[1]}/`,
          platform: "tiktok",
          videoId: segments[1],
          suggestedCreator: "",
        },
      };
    }
    if (host === "m.tiktok.com" && segments.length >= 2 && segments[0] === "v") {
      const id = segments[1].replace(/\.html$/i, "");
      if (TIKTOK_NUMERIC_ID.test(id)) {
        return {
          ok: true,
          value: {
            url: `https://m.tiktok.com/v/${id}.html`,
            platform: "tiktok",
            videoId: id,
            suggestedCreator: "",
          },
        };
      }
    }
    return {
      ok: false,
      error: "Paste a TikTok video link (e.g. tiktok.com/@name/video/... or vm.tiktok.com/...).",
    };
  }

  if (host === "youtu.be") {
    const id = segments[0];
    if (id && YOUTUBE_ID.test(id)) {
      return {
        ok: true,
        value: {
          url: `https://www.youtube.com/watch?v=${id}`,
          platform: "youtube",
          videoId: id,
          suggestedCreator: "",
        },
      };
    }
    return { ok: false, error: "Paste a valid youtu.be video link." };
  }

  if (host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com") {
    if (segments[0] === "shorts" && segments[1] && YOUTUBE_ID.test(segments[1])) {
      return {
        ok: true,
        value: {
          url: `https://www.youtube.com/shorts/${segments[1]}`,
          platform: "youtube-shorts",
          videoId: segments[1],
          suggestedCreator: "",
        },
      };
    }
    if (segments[0] === "watch") {
      const id = parsed.searchParams.get("v");
      if (id && YOUTUBE_ID.test(id)) {
        return {
          ok: true,
          value: {
            url: `https://www.youtube.com/watch?v=${id}`,
            platform: "youtube",
            videoId: id,
            suggestedCreator: "",
          },
        };
      }
    }
    return {
      ok: false,
      error: "Paste a YouTube watch or Shorts link (youtube.com/watch?v=... or youtube.com/shorts/...).",
    };
  }

  return { ok: false, error: "Only TikTok and YouTube links are supported right now." };
}

export function sanitizeCreator(raw: string): string {
  return raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 80);
}

export function shellQuote(value: string): string {
  const clean = value.replace(/[\x00-\x1f\x7f]+/g, "");
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

export function buildIngestCommand(input: {
  url: string;
  lane: LaneType;
  creator?: string;
  kidSafe?: boolean;
}): string {
  const parts = ["python3 ingest_url.py", shellQuote(input.url), "--lane", input.lane];
  const creator = sanitizeCreator(input.creator ?? "");
  if (creator) parts.push("--creator", shellQuote(creator));
  if (input.kidSafe) parts.push("--kid-safe");
  return parts.join(" ");
}

export function buildBatchCommands(items: readonly QueuedClip[]): string {
  return items.map((item) => buildIngestCommand(item)).join("\n");
}

export function queueStorageKey(userId: string | null): string {
  return `sprout:${userId ?? "local"}:ingest-queue`;
}

function isQueuedClip(value: unknown): value is QueuedClip {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.url === "string" &&
    (entry.platform === "tiktok" || entry.platform === "youtube-shorts" || entry.platform === "youtube") &&
    (entry.lane === "cantonese" || entry.lane === "mandarin") &&
    typeof entry.creator === "string" &&
    typeof entry.kidSafe === "boolean" &&
    typeof entry.addedAt === "string"
  );
}

export function loadIngestQueue(userId: string | null): QueuedClip[] {
  try {
    const raw = window.localStorage.getItem(queueStorageKey(userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isQueuedClip).slice(0, MAX_QUEUE_ITEMS);
  } catch {
    return [];
  }
}

export function saveIngestQueue(userId: string | null, items: readonly QueuedClip[]): void {
  try {
    window.localStorage.setItem(queueStorageKey(userId), JSON.stringify(items.slice(0, MAX_QUEUE_ITEMS)));
  } catch {
    // Ignore quota or storage unavailability errors.
  }
}

export function enqueueClip(
  items: readonly QueuedClip[],
  entry: Omit<QueuedClip, "id" | "addedAt">,
  now: Date = new Date(),
): QueuedClip[] {
  const next: QueuedClip = {
    ...entry,
    creator: sanitizeCreator(entry.creator),
    id: `${entry.platform}:${entry.url}`,
    addedAt: now.toISOString(),
  };
  const rest = items.filter((existing) => existing.url !== entry.url);
  return [next, ...rest].slice(0, MAX_QUEUE_ITEMS);
}

export function removeQueuedClip(items: readonly QueuedClip[], id: string): QueuedClip[] {
  return items.filter((entry) => entry.id !== id);
}
