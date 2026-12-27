import type { SproutStorage } from "./storage";

export interface SproutMigration {
  id: number;
  name: string;
  statements: readonly string[];
}

const copyCardTexts = `
  DELETE FROM card_texts WHERE card_id = NEW.id
    AND ((lang = 'cantonese' AND NEW.canto_trad = '') OR (lang = 'mandarin' AND NEW.mando_trad = ''));
  INSERT INTO card_texts (card_id, lang, text, reading)
    SELECT NEW.id, 'cantonese', NEW.canto_trad, NEW.canto_jyutping WHERE NEW.canto_trad != ''
    UNION ALL SELECT NEW.id, 'mandarin', NEW.mando_trad, NEW.mando_pinyin WHERE NEW.mando_trad != ''
    ON CONFLICT (card_id, lang) DO UPDATE SET text = excluded.text, reading = excluded.reading;`;

/** The way back. A row that already matches is not written, so the two directions stop, with or without recursive triggers. */
const copyToCard = [["cantonese", "canto_trad", "canto_jyutping"], ["mandarin", "mando_trad", "mando_pinyin"]].map(([lang, text, reading]) => `
  UPDATE ear_cards SET ${text} = NEW.text, ${reading} = NEW.reading
    WHERE NEW.lang = '${lang}' AND id = NEW.card_id AND (${text} != NEW.text OR ${reading} != NEW.reading);`).join("");

export const sproutMigrations: readonly SproutMigration[] = [
  {
    id: 1,
    name: "watch_words_prefs_graph",
    statements: [
      `CREATE TABLE IF NOT EXISTS known_words (
        lane TEXT NOT NULL,
        word TEXT NOT NULL,
        reading TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('tap', 'review')),
        known_at TEXT NOT NULL,
        PRIMARY KEY (lane, word, reading)
      )`,
      `CREATE TABLE IF NOT EXISTS saved_words (
        card_id TEXT PRIMARY KEY,
        lane TEXT NOT NULL,
        word TEXT NOT NULL,
        reading TEXT NOT NULL,
        clip_id TEXT NOT NULL DEFAULT '',
        line_id TEXT NOT NULL DEFAULT '',
        word_id TEXT NOT NULL DEFAULT '',
        line_text TEXT NOT NULL DEFAULT '',
        line_english TEXT NOT NULL DEFAULT '',
        clip_audio_ref TEXT,
        memory_trick TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
      "CREATE UNIQUE INDEX IF NOT EXISTS saved_words_word_unique ON saved_words(lane, word, reading)",
      `CREATE TABLE IF NOT EXISTS saved_lines (
        clip_id TEXT NOT NULL,
        line_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        text TEXT NOT NULL,
        english TEXT NOT NULL DEFAULT '',
        clip_audio_ref TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (clip_id, line_id)
      )`,
      `CREATE TABLE IF NOT EXISTS user_prefs (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        strictness TEXT NOT NULL DEFAULT 'normal',
        heritage_tolerance INTEGER NOT NULL DEFAULT 0,
        reading_mode TEXT NOT NULL DEFAULT 'both',
        display_opts TEXT NOT NULL DEFAULT '{}',
        voice_ref TEXT,
        audience_preset TEXT,
        onboarding_completed INTEGER NOT NULL DEFAULT 0,
        focus_node_ids TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS my_tables (
        table_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        joined_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS graph_progress (
        node_id TEXT PRIMARY KEY,
        mastery INTEGER NOT NULL DEFAULT 0 CHECK (mastery BETWEEN 0 AND 3),
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: 2,
    name: "review_log_hint_mode",
    statements: [
      "ALTER TABLE review_logs ADD COLUMN hint INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE review_logs ADD COLUMN mode TEXT NOT NULL DEFAULT 'flip'",
    ],
  },
  {
    id: 3,
    name: "journey_prefs",
    statements: [
      "ALTER TABLE user_prefs ADD COLUMN avatar_id TEXT",
      "ALTER TABLE user_prefs ADD COLUMN journey_marks TEXT NOT NULL DEFAULT '{}'",
    ],
  },
  {
    id: 4,
    name: "bite_history",
    statements: [
      `CREATE TABLE IF NOT EXISTS bite_history (
        bite_id TEXT NOT NULL, day TEXT NOT NULL, lane TEXT NOT NULL, seen_at TEXT NOT NULL,
        feedback TEXT CHECK (feedback IN ('again', 'boring', 'too_hard')), PRIMARY KEY (bite_id, day)
      )`,
      "CREATE TABLE IF NOT EXISTS solo_days (lane TEXT NOT NULL, day TEXT NOT NULL, bites TEXT NOT NULL, PRIMARY KEY (lane, day))",
    ],
  },
  {
    // Cantonese and Mandarin stay in ear_cards. The triggers keep the two tables in step, whoever writes: this Worker, an older one after a rollback, or direct SQL.
    id: 5,
    name: "card_texts",
    statements: [
      `CREATE TABLE IF NOT EXISTS card_texts (
        card_id TEXT NOT NULL REFERENCES ear_cards(id) ON DELETE CASCADE,
        lang TEXT NOT NULL,
        text TEXT NOT NULL,
        reading TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        audio_ref TEXT,
        PRIMARY KEY (card_id, lang)
      ) WITHOUT ROWID`,
      `INSERT OR IGNORE INTO card_texts (card_id, lang, text, reading)
       SELECT id, 'cantonese', canto_trad, canto_jyutping FROM ear_cards WHERE canto_trad != ''
       UNION ALL SELECT id, 'mandarin', mando_trad, mando_pinyin FROM ear_cards WHERE mando_trad != ''`,
      `CREATE TRIGGER IF NOT EXISTS ear_cards_text_insert AFTER INSERT ON ear_cards BEGIN${copyCardTexts} END`,
      `CREATE TRIGGER IF NOT EXISTS ear_cards_text_update
       AFTER UPDATE OF canto_trad, canto_jyutping, mando_trad, mando_pinyin ON ear_cards BEGIN${copyCardTexts} END`,
      `CREATE TRIGGER IF NOT EXISTS card_texts_insert AFTER INSERT ON card_texts BEGIN${copyToCard} END`,
      `CREATE TRIGGER IF NOT EXISTS card_texts_update AFTER UPDATE OF text, reading ON card_texts BEGIN${copyToCard} END`,
      `CREATE TRIGGER IF NOT EXISTS card_texts_delete AFTER DELETE ON card_texts BEGIN
        UPDATE ear_cards SET canto_trad = '', canto_jyutping = '' WHERE OLD.lang = 'cantonese' AND id = OLD.card_id AND canto_trad != '';
        UPDATE ear_cards SET mando_trad = '', mando_pinyin = '' WHERE OLD.lang = 'mandarin' AND id = OLD.card_id AND mando_trad != '';
      END`,
      `CREATE TRIGGER IF NOT EXISTS card_texts_key BEFORE UPDATE ON card_texts WHEN OLD.card_id != NEW.card_id OR OLD.lang != NEW.lang
       BEGIN SELECT RAISE(ABORT, 'Insert a new card text instead'); END`,
    ],
  },
];

export function runSproutMigrations(
  storage: SproutStorage,
  now: number = Date.now(),
  migrations: readonly SproutMigration[] = sproutMigrations,
): void {
  storage.query(
    "CREATE TABLE IF NOT EXISTS _sprout_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  const applied = new Map(
    storage
      .query<{ id: number; name: string }>("SELECT id, name FROM _sprout_migrations")
      .map((row) => [row.id, row.name]),
  );
  for (const migration of migrations) {
    const name = applied.get(migration.id);
    if (name === migration.name) continue;
    if (name !== undefined) {
      throw new Error(`Sprout migration ${migration.id} was applied as ${name}. Append a migration instead.`);
    }
    storage.transaction(() => {
      for (const statement of migration.statements) storage.query(statement);
      storage.query(
        "INSERT INTO _sprout_migrations (id, name, applied_at) VALUES (?, ?, ?)",
        migration.id,
        migration.name,
        new Date(now).toISOString(),
      );
    });
  }
}
