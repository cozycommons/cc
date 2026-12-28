import type { EarCardRow } from "./app";
import { CardText } from "./contracts/words.ts";
import { MediaRef } from "./contracts/watch.ts";
import { bundledText, languageIds, getLanguage, type LanguageId } from "./languages.ts";
import { parseJson } from "./routes/context";
import { columnsOf, type SproutStorage, type SqlValue } from "./storage";

export type CardTexts = Partial<Record<LanguageId, CardText>>;
export type EarCard = EarCardRow & { texts?: CardTexts };

const bundled = languageIds.filter((id) => getLanguage(id).bundled);

/** Adds `texts` to a card that has more than its own columns hold, so every older card reads back unchanged. */
function withTexts(storage: SproutStorage, userId: string, cards: EarCardRow[]): EarCard[] {
  const rows = storage.query<{ card_id: string; lang: LanguageId; text: string; reading: string; notes: string; audio_ref: string | null }>(
    `SELECT * FROM card_texts WHERE user_id = ? AND card_id IN (SELECT value FROM json_each(?))
       AND (lang NOT IN (SELECT value FROM json_each(?)) OR notes != '' OR audio_ref IS NOT NULL)`,
    userId,
    JSON.stringify(cards.map(({ id }) => id)),
    JSON.stringify(bundled),
  );
  const texts = Map.groupBy(rows, (row) => row.card_id);
  return cards.map((card) => {
    const extra = texts.get(card.id);
    if (!extra) return card;
    const entries = extra.map(({ lang, text, reading, notes, audio_ref }) =>
      [lang, { text, reading, notes, audio_ref: parseJson(MediaRef.nullable(), audio_ref, null) }] as const);
    return { ...card, texts: Object.fromEntries(entries) } as EarCard;
  });
}

/** The learner's own cards. `rest` follows `WHERE user_id = ?`, so a condition in it starts with AND. */
export const readCards = (storage: SproutStorage, userId: string, rest: string, ...bindings: SqlValue[]): EarCard[] =>
  withTexts(storage, userId, storage.query<EarCardRow>(
    `SELECT ${columnsOf("ear_cards")} FROM ear_cards WHERE user_id = ? ${rest}`, userId, ...bindings));

export interface NewCard {
  source_kind: string;
  source_id: string;
  pack_id?: string;
  texts: Partial<Record<LanguageId, Pick<CardText, "text" | "reading"> & Partial<CardText>>>;
  english: string;
  bridge_note?: string;
}

/** Call this inside a transaction. A trigger copies Cantonese and Mandarin into `card_texts`, so only the rest is written here. */
export function insertCard(storage: SproutStorage, userId: string, card: NewCard, now: number): string {
  const id = crypto.randomUUID();
  const { cantonese, mandarin } = card.texts;
  storage.query(
    `INSERT INTO ear_cards (
      user_id, id, source_kind, source_id, pack_id, canto_trad, canto_jyutping,
      mando_trad, mando_pinyin, english, bridge_note, stability, difficulty,
      reps, lapses, due_at, last_reviewed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 5.0, 0, 0, ?, NULL, ?)`,
    userId, id, card.source_kind, card.source_id, card.pack_id ?? "",
    cantonese?.text ?? "", cantonese?.reading ?? "", mandarin?.text ?? "", mandarin?.reading ?? "",
    card.english, card.bridge_note ?? "", now, new Date(now).toISOString(),
  );
  for (const lang of languageIds) {
    const entry = card.texts[lang];
    if (!entry?.text || (bundled.includes(lang) && !entry.notes && !entry.audio_ref)) continue;
    storage.query(
      `INSERT INTO card_texts (user_id, card_id, lang, text, reading, notes, audio_ref) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, card_id, lang) DO UPDATE SET notes = excluded.notes, audio_ref = excluded.audio_ref`,
      userId, id, lang, entry.text, entry.reading, entry.notes ?? "", entry.audio_ref ? JSON.stringify(entry.audio_ref) : null,
    );
  }
  return id;
}

/** The languages that a phrase pack item or bridge pair has a field for. */
export const bundledTexts = (item: object): NewCard["texts"] => Object.fromEntries(bundled.map((id) => [id, bundledText(item, id)]));
