import { isScored, type LanguageId, type ScoredLanguage } from "../languages";

export type SurfaceName = "theater" | "paper";

export interface ToneInfo {
  tone: number;
  name: string;
  chao: readonly number[];
  color: Record<SurfaceName, string>;
}

export const tones: Record<ScoredLanguage, readonly ToneInfo[]> = {
  cantonese: [
    { tone: 1, name: "high level", chao: [5, 5], color: { theater: "#FF6B6B", paper: "#C62828" } },
    { tone: 2, name: "high rising", chao: [2, 5], color: { theater: "#FFB020", paper: "#8A5200" } },
    { tone: 3, name: "mid level", chao: [3, 3], color: { theater: "#4CD07D", paper: "#1E7A46" } },
    { tone: 4, name: "low falling", chao: [2, 1], color: { theater: "#5AA9FF", paper: "#1F5FBF" } },
    { tone: 5, name: "low rising", chao: [2, 3], color: { theater: "#C08BFF", paper: "#7A3FC0" } },
    { tone: 6, name: "low level", chao: [2, 2], color: { theater: "#3FD0C9", paper: "#0F766E" } },
  ],
  mandarin: [
    { tone: 1, name: "high level", chao: [5, 5], color: { theater: "#FF6B6B", paper: "#C62828" } },
    { tone: 2, name: "rising", chao: [3, 5], color: { theater: "#FFB020", paper: "#8A5200" } },
    { tone: 3, name: "dipping", chao: [2, 1, 4], color: { theater: "#4CD07D", paper: "#1E7A46" } },
    { tone: 4, name: "falling", chao: [5, 1], color: { theater: "#5AA9FF", paper: "#1F5FBF" } },
    { tone: 5, name: "neutral", chao: [3], color: { theater: "#A1A1AA", paper: "#5F6673" } },
  ],
};

export function toneInfo(lane: LanguageId, tone: number): ToneInfo | undefined {
  return isScored(lane) ? tones[lane].find((entry) => entry.tone === tone) : undefined;
}

export function toneColor(lane: LanguageId, tone: number): string {
  return `var(--tone-${lane}-${tone}, currentColor)`;
}

export function toneVars(surface: SurfaceName): Record<string, string> {
  return Object.fromEntries(
    Object.entries(tones).flatMap(([lane, entries]) =>
      entries.map((entry) => [`--tone-${lane}-${entry.tone}`, entry.color[surface]]),
    ),
  );
}
