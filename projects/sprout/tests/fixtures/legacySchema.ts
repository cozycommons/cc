import type { SproutMigration } from "../../src/migrations.ts";

// The storage that each learner and each family table had before SproutDO. Tests fill old objects with it. Do not change it.

export const legacySchema = [
  `CREATE TABLE IF NOT EXISTS learner_prefs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    primary_lane TEXT NOT NULL DEFAULT 'cantonese',
    bridge_visible INTEGER NOT NULL DEFAULT 1,
    script_mode TEXT NOT NULL DEFAULT 'traditional',
    local_plugin_url TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS level_profiles (
    lane TEXT PRIMARY KEY,
    ear_band INTEGER NOT NULL DEFAULT 1,
    tone_score REAL NOT NULL DEFAULT 0,
    read_band INTEGER NOT NULL DEFAULT 1,
    speak_band INTEGER NOT NULL DEFAULT 1,
    summary TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ear_cards (
    id TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    pack_id TEXT NOT NULL DEFAULT '',
    canto_trad TEXT NOT NULL DEFAULT '',
    canto_jyutping TEXT NOT NULL DEFAULT '',
    mando_trad TEXT NOT NULL DEFAULT '',
    mando_pinyin TEXT NOT NULL DEFAULT '',
    english TEXT NOT NULL,
    bridge_note TEXT NOT NULL DEFAULT '',
    stability REAL NOT NULL DEFAULT 1.0,
    difficulty REAL NOT NULL DEFAULT 5.0,
    reps INTEGER NOT NULL DEFAULT 0,
    lapses INTEGER NOT NULL DEFAULT 0,
    due_at REAL NOT NULL,
    last_reviewed_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS review_logs (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    reviewed_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS user_corpus (
    id TEXT PRIMARY KEY,
    language TEXT NOT NULL,
    text TEXT NOT NULL,
    reading TEXT NOT NULL DEFAULT '',
    english TEXT NOT NULL DEFAULT '',
    source_label TEXT NOT NULL DEFAULT 'personal',
    notes TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    UNIQUE(language, text)
  )`,
  `CREATE TABLE IF NOT EXISTS tutor_sessions (
    id TEXT PRIMARY KEY,
    lane TEXT NOT NULL,
    title TEXT NOT NULL,
    raw_notes TEXT NOT NULL,
    extracted_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS course_progress (
    lesson_id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    completed_at TEXT NOT NULL
  )`,
];

export const legacyIndexes = [
  "CREATE UNIQUE INDEX IF NOT EXISTS ear_cards_source_unique ON ear_cards(source_kind, source_id) WHERE source_id != ''",
  "CREATE INDEX IF NOT EXISTS ear_cards_due_idx ON ear_cards(due_at)",
  "CREATE INDEX IF NOT EXISTS user_corpus_lang_created_idx ON user_corpus(language, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS tutor_sessions_created_idx ON tutor_sessions(created_at DESC)",
  "CREATE INDEX IF NOT EXISTS course_progress_course_idx ON course_progress(course_id)",
];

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

export const legacyMigrations: readonly SproutMigration[] = [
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
    // Cantonese and Mandarin stay in ear_cards. The triggers keep the two tables in step, whoever writes: this Worker, or an older one after a rollback.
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

export const legacyTableSchema = [
  `CREATE TABLE IF NOT EXISTS tables (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, tz TEXT NOT NULL, invite_hash TEXT NOT NULL,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS table_members (
    user_id TEXT PRIMARY KEY, seat INTEGER NOT NULL UNIQUE CHECK (seat BETWEEN 1 AND 6),
    display_name TEXT NOT NULL, avatar_id TEXT NOT NULL, joined_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS table_bites (
    day TEXT NOT NULL, slot INTEGER NOT NULL, bite_id TEXT NOT NULL, title TEXT NOT NULL,
    PRIMARY KEY (day, slot)
  )`,
  `CREATE TABLE IF NOT EXISTS table_completions (
    day TEXT NOT NULL, slot INTEGER NOT NULL, user_id TEXT NOT NULL, score REAL, completed_at TEXT NOT NULL,
    PRIMARY KEY (day, slot, user_id)
  )`,
];
