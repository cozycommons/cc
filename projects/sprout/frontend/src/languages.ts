import type { PhrasePack } from "./api";
import { bundledText, getLanguage, type LanguageId, type ReadingSystem, type StarterLanguage } from "../../src/languages.ts";

export * from "../../src/languages.ts";

const readingNames: Record<ReadingSystem, string> = {
  jyutping: "Jyutping", pinyin: "Pinyin", kana: "Kana", romaji: "Romaji", romaja: "Romaja", none: "Reading",
};
export const readingName = (id: LanguageId): string => readingNames[getLanguage(id).readingSystem];
/** For the `lang` attribute, which picks the font and the screen reader's voice. */
export const langTag = (id: LanguageId): string => getLanguage(id).bcp47;
/** For text that is Chinese in either language, so both use one font. */
export const scriptTag = (id: LanguageId): string => (getLanguage(id).script === "Hant" ? "zh-Hant" : langTag(id));
export const labelOf = (id: LanguageId): string => getLanguage(id).label;

/** The two languages the phrase packs pair up, named as the bridge shows them. */
export const bridgeNames: Record<StarterLanguage, { to: StarterLanguage; name: string; place: string }> = {
  cantonese: { to: "mandarin", name: "HK Cantonese", place: "HK" },
  mandarin: { to: "cantonese", name: "Taiwan Mandarin", place: "TW" },
};
/** One side of a phrase pack item. */
export const phraseIn = (item: PhrasePack["items"][number], id: StarterLanguage) => ({
  ...bundledText(item, id),
  ...{
    cantonese: { units: item.canto_units, audio: item.audio_canto_url },
    mandarin: { units: item.mando_units, audio: item.audio_mando_url },
  }[id],
});
export const phraseNames: Record<StarterLanguage, string> = { cantonese: "Cantonese", mandarin: "Taiwan Mandarin" };
