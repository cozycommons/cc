import type { StarterLanguage } from "./languages";

export type ExportedLanguageChat = {
  id: string;
  title: string;
  updatedAt: string;
  detectedLane: StarterLanguage;
  chineseLineCount: number;
  previewLines: string[];
  rawNotes: string;
};

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;
/** One of these is enough in a short chat. The others can also be made by two Mandarin words side by side. */
const CANTO_ONLY_RE = /[唔咗佢嘅冇喺啲哋嚟嘢攰畀]|[食飲做買睇]咩|食飯未?[呀啊？?]|飲茶未[呀啊？?]/g;
const CANTO_LIKELY_RE = /[睇咁搵俾]|(?<!關)係(?!數)|食飯|[食飲做買睇]乜|呢[個啲度]|邊[個度]|點解(?![釋释決决散開开除放])|點樣|埋單/g;
const LINES_PER_MARKER = 4;

type RawMappingNode = {
  message?: {
    author?: { role?: string };
    content?: { parts?: unknown[]; text?: string };
    create_time?: number | null;
  } | null;
};

type RawConversation = {
  id?: string;
  conversation_id?: string;
  title?: string;
  create_time?: number | null;
  update_time?: number | null;
  mapping?: Record<string, RawMappingNode>;
};

function stripFencedCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ");
}

function extractChineseLines(text: string): string[] {
  const cleaned = stripFencedCode(text);
  const out: string[] = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine
      .replace(/^\s*(?:[-*•>]+\s*|\d+[.)]\s+)/, "")
      .replace(/\*\*/g, "")
      .trim();
    if (!line || line.length < 2 || line.length > 180) continue;
    if (!HAN_RE.test(line)) continue;
    out.push(line);
  }
  return out;
}

function extractPartText(part: unknown): string {
  if (typeof part === "string") return part;
  if (part && typeof part === "object") {
    const obj = part as { text?: unknown; transcript?: unknown };
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.transcript === "string") return obj.transcript;
  }
  return "";
}

function formatEpochDate(rawTs: unknown): string {
  if (typeof rawTs !== "number" || !Number.isFinite(rawTs) || rawTs <= 0) return "";
  const ms = rawTs > 1e12 ? rawTs : rawTs * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

export function parseChatGptExportClientSide(rawJson: string): ExportedLanguageChat[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("That file is not valid JSON. Choose conversations.json from a ChatGPT export.");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Expected an array of conversations (OpenAI conversations.json format).");
  }

  const results: ExportedLanguageChat[] = [];
  for (let idx = 0; idx < parsed.length; idx += 1) {
    const conv = parsed[idx] as RawConversation | null;
    if (!conv || typeof conv !== "object" || !conv.mapping || typeof conv.mapping !== "object") {
      continue;
    }
    const messages = Object.values(conv.mapping)
      .map((node) => node?.message)
      .filter((m): m is NonNullable<RawMappingNode["message"]> => {
        if (!m || typeof m !== "object") return false;
        const role = m.author?.role;
        return role === "user" || role === "assistant";
      })
      .sort((a, b) => (a.create_time ?? 0) - (b.create_time ?? 0));

    const seen = new Set<string>();
    const lines: string[] = [];
    for (const msg of messages) {
      const parts = Array.isArray(msg.content?.parts)
        ? msg.content.parts.map(extractPartText).filter(Boolean)
        : typeof msg.content?.text === "string"
          ? [msg.content.text]
          : [];
      for (const part of parts) {
        for (const ln of extractChineseLines(part)) {
          if (!seen.has(ln)) {
            seen.add(ln);
            lines.push(ln);
          }
        }
      }
    }

    if (lines.length === 0) continue;
    const joined = lines.join("\n");
    const cantoOnly = joined.match(CANTO_ONLY_RE)?.length ?? 0;
    const cantoHits = cantoOnly + (joined.match(CANTO_LIKELY_RE)?.length ?? 0);
    const title = String(conv.title || `ChatGPT Session ${idx + 1}`).trim();
    const titleCanto = /canton|jyutping|hk|hong kong|廣東|粵語/i.test(title);
    const detectedLane: StarterLanguage =
      titleCanto || cantoHits >= 2 || (cantoOnly > 0 && cantoOnly * LINES_PER_MARKER >= lines.length) ? "cantonese" : "mandarin";
    const updatedAt = formatEpochDate(conv.update_time ?? conv.create_time);

    results.push({
      id: String(conv.id || conv.conversation_id || `conv-${idx}`),
      title,
      updatedAt,
      detectedLane,
      chineseLineCount: lines.length,
      previewLines: lines.slice(0, 4),
      rawNotes: lines.slice(0, 24).join("\n"),
    });
  }

  return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
