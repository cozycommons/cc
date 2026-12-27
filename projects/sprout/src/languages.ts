/** Every language Sprout can store, check and practise. Add one here; nothing else lists them. Keep this free of runtime imports, because the page loads it first. */

export const readingSystems = ["jyutping", "pinyin", "kana", "romaji", "romaja", "none"] as const;
export type ReadingSystem = (typeof readingSystems)[number];

/** Where cards, phrase packs and the open bank keep a language that shipped before `card_texts`. */
interface BundledFields { text: string; reading: string }

export interface Language {
  id: string;
  label: string;
  region: string;
  /** The label with its region, such as "Hong Kong Cantonese". */
  regionalLabel: string;
  nativeLabel: string;
  bcp47: string;
  /** Tags that content files may use. The most specific match wins, so zh-HK is Cantonese and zh is Mandarin. */
  contentTags: readonly string[];
  script: "Hant" | "Latn";
  readingSystem: ReadingSystem;
  /** Tones counted from 1, or 0 for a language without them. */
  tones: number;
  direction: "ltr" | "rtl";
  /** A pattern for the browser voice to use when none has the exact `bcp47` tag. */
  ttsVoiceHint: string;
  /** The speech agent can score it. */
  scored: boolean;
  /** Has its own road, scene and starter bites, so the app offers it to everyone. */
  supportedByDefault: boolean;
  bundled?: BundledFields;
}

const registry = {
  cantonese: {
    id: "cantonese", label: "Cantonese", region: "Hong Kong", regionalLabel: "Hong Kong Cantonese", nativeLabel: "廣東話",
    bcp47: "zh-HK", contentTags: ["yue", "zh-HK"], script: "Hant", readingSystem: "jyutping", tones: 6, direction: "ltr",
    ttsVoiceHint: "zh[-_]hk|yue", scored: true, supportedByDefault: true,
    bundled: { text: "canto_trad", reading: "canto_jyutping" },
  },
  mandarin: {
    id: "mandarin", label: "Mandarin", region: "Taiwan", regionalLabel: "Taiwan Mandarin", nativeLabel: "國語",
    bcp47: "zh-TW", contentTags: ["cmn", "zh"], script: "Hant", readingSystem: "pinyin", tones: 5, direction: "ltr",
    ttsVoiceHint: "zh[-_](?:tw|cn)", scored: true, supportedByDefault: true,
    bundled: { text: "mando_trad", reading: "mando_pinyin" },
  },
  spanish: {
    id: "spanish", label: "Spanish", region: "Mexico", regionalLabel: "Mexican Spanish", nativeLabel: "Español",
    bcp47: "es-MX", contentTags: ["es"], script: "Latn", readingSystem: "none", tones: 0, direction: "ltr",
    ttsVoiceHint: "^es\\b", scored: false, supportedByDefault: false,
  },
} as const satisfies Record<string, Language>;

type Registry = typeof registry;
export type LanguageId = keyof Registry;
type Where<Shape> = { [Id in LanguageId]: Registry[Id] extends Shape ? Id : never }[LanguageId];
/** Languages with their own road, scene and starter bites. */
export type StarterLanguage = Where<{ supportedByDefault: true }>;
export type ScoredLanguage = Where<{ scored: true }>;

export const DEFAULT_LANGUAGE = "cantonese" satisfies StarterLanguage;

export const languageIds = Object.keys(registry) as [LanguageId, ...LanguageId[]];
export const starterLanguages = languageIds.filter((id): id is StarterLanguage => registry[id].supportedByDefault);
export const scoredLanguages = languageIds.filter((id): id is ScoredLanguage => registry[id].scored);

export const isSupportedLanguage = (value: unknown): value is LanguageId => typeof value === "string" && Object.hasOwn(registry, value);
export const getLanguage = (id: LanguageId): Language => registry[id];
export const listLanguages = (): Language[] => languageIds.map(getLanguage);

export const hasStarterContent = (id: LanguageId): id is StarterLanguage => registry[id].supportedByDefault;
export const isScored = (id: LanguageId): id is ScoredLanguage => registry[id].scored;

/** The language a registry id or BCP 47 tag names, or null when Sprout does not have it. */
export function languageFromTag(tag: string): LanguageId | null {
  const value = tag.trim().toLowerCase();
  const parts = value.split(/[-_]/);
  if (isSupportedLanguage(parts[0])) return parts[0];
  const score = (known: string) => {
    const [primary, ...rest] = known.toLowerCase().split("-");
    return primary === parts[0] && rest.every((part) => parts.includes(part)) ? rest.length + 1 : 0;
  };
  const best = listLanguages()
    .map(({ id, contentTags }) => ({ id, score: Math.max(...contentTags.map(score)) }))
    .sort((a, b) => b.score - a.score)[0];
  return best.score > 0 ? (best.id as LanguageId) : null;
}

const letters: Record<Language["script"], RegExp> = { Hant: /[\u3400-\u4dbf\u4e00-\u9fff]/, Latn: /\p{Script=Latin}/u };
/** Whether text has any letter of the language's script. */
export const usesScript = (id: LanguageId, text: string): boolean => letters[getLanguage(id).script].test(text);

const pinyinMarks = "\u0304\u0301\u030c\u0300";
/** The tone a reading of one syllable ends in or carries, or 0 for a language without tones. */
export function toneOfReading(id: LanguageId, reading: string): number {
  const { readingSystem, tones } = getLanguage(id);
  if (tones === 0) return 0;
  if (readingSystem === "jyutping") return Number(reading.slice(-1));
  const mark = reading.normalize("NFD").match(/[\u0304\u0301\u030c\u0300]/)?.[0];
  return mark ? pinyinMarks.indexOf(mark) + 1 : 5;
}

export interface LanguageText { text: string; reading: string }

/** The language's text in a card, phrase or bridge pair that has one field per bundled language. */
export function bundledText(item: object, id: LanguageId): LanguageText {
  const fields = getLanguage(id).bundled;
  const read = (key: string | undefined) => {
    const value = key === undefined ? undefined : (item as Record<string, unknown>)[key];
    return typeof value === "string" ? value : "";
  };
  return { text: read(fields?.text), reading: read(fields?.reading) };
}

/** Every language a card or phrase has text in. `texts` holds the languages without fields of their own. */
export function cardTexts(item: object & { texts?: Partial<Record<LanguageId, LanguageText>> }): (LanguageText & { lane: LanguageId })[] {
  return languageIds.map((lane) => ({ lane, ...(item.texts?.[lane] ?? bundledText(item, lane)) })).filter(({ text }) => text);
}
