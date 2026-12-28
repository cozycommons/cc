import { TABLE_SEATS } from "./contracts/limits.ts";
import type { SproutStorage } from "./storage";

export interface SproutMigration {
  id: number;
  name: string;
  statements: readonly string[];
}

const copyCardTexts = `
  DELETE FROM card_texts WHERE user_id = NEW.user_id AND card_id = NEW.id
    AND ((lang = 'cantonese' AND NEW.canto_trad = '') OR (lang = 'mandarin' AND NEW.mando_trad = ''));
  INSERT INTO card_texts (user_id, card_id, lang, text, reading)
    SELECT NEW.user_id, NEW.id, 'cantonese', NEW.canto_trad, NEW.canto_jyutping WHERE NEW.canto_trad != ''
    UNION ALL SELECT NEW.user_id, NEW.id, 'mandarin', NEW.mando_trad, NEW.mando_pinyin WHERE NEW.mando_trad != ''
    ON CONFLICT (user_id, card_id, lang) DO UPDATE SET text = excluded.text, reading = excluded.reading;`;

/** The way back. A row that already matches is not written, so the two directions stop, with or without recursive triggers. */
const copyToCard = [["cantonese", "canto_trad", "canto_jyutping"], ["mandarin", "mando_trad", "mando_pinyin"]].map(([lang, text, reading]) => `
  UPDATE ear_cards SET ${text} = NEW.text, ${reading} = NEW.reading
    WHERE NEW.lang = '${lang}' AND user_id = NEW.user_id AND id = NEW.card_id AND (${text} != NEW.text OR ${reading} != NEW.reading);`).join("");

/**
 * Every learner shares this one database. Each learner table starts its keys and indexes with `user_id`,
 * so two learners can hold the same card, lesson or word, and reading one learner never scans another.
 */
export const sproutMigrations: readonly SproutMigration[] = [
  {
    id: 1,
    name: "singleton",
    statements: [
      `CREATE TABLE learner_prefs (
        user_id TEXT NOT NULL PRIMARY KEY,
        primary_lane TEXT NOT NULL DEFAULT 'cantonese',
        bridge_visible INTEGER NOT NULL DEFAULT 1,
        script_mode TEXT NOT NULL DEFAULT 'traditional',
        local_plugin_url TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE user_prefs (
        user_id TEXT NOT NULL PRIMARY KEY,
        strictness TEXT NOT NULL DEFAULT 'normal',
        heritage_tolerance INTEGER NOT NULL DEFAULT 0,
        reading_mode TEXT NOT NULL DEFAULT 'both',
        display_opts TEXT NOT NULL DEFAULT '{}',
        voice_ref TEXT,
        audience_preset TEXT,
        onboarding_completed INTEGER NOT NULL DEFAULT 0,
        focus_node_ids TEXT NOT NULL DEFAULT '[]',
        avatar_id TEXT,
        journey_marks TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE level_profiles (
        user_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        ear_band INTEGER NOT NULL DEFAULT 1,
        tone_score REAL NOT NULL DEFAULT 0,
        read_band INTEGER NOT NULL DEFAULT 1,
        speak_band INTEGER NOT NULL DEFAULT 1,
        summary TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, lane)
      )`,
      `CREATE TABLE ear_cards (
        user_id TEXT NOT NULL,
        id TEXT NOT NULL,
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
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, id)
      )`,
      "CREATE UNIQUE INDEX ear_cards_source_unique ON ear_cards(user_id, source_kind, source_id) WHERE source_id != ''",
      "CREATE INDEX ear_cards_due_idx ON ear_cards(user_id, due_at, created_at DESC, id)",
      `CREATE TABLE review_logs (
        user_id TEXT NOT NULL,
        id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        rating INTEGER NOT NULL,
        reviewed_at TEXT NOT NULL,
        hint INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'flip',
        PRIMARY KEY (user_id, id)
      )`,
      "CREATE INDEX review_logs_card_idx ON review_logs(user_id, card_id)",
      `CREATE TABLE user_corpus (
        user_id TEXT NOT NULL,
        id TEXT NOT NULL,
        language TEXT NOT NULL,
        text TEXT NOT NULL,
        reading TEXT NOT NULL DEFAULT '',
        english TEXT NOT NULL DEFAULT '',
        source_label TEXT NOT NULL DEFAULT 'personal',
        notes TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, id),
        UNIQUE (user_id, language, text)
      )`,
      "CREATE INDEX user_corpus_lang_created_idx ON user_corpus(user_id, language, created_at DESC)",
      `CREATE TABLE tutor_sessions (
        user_id TEXT NOT NULL,
        id TEXT NOT NULL,
        lane TEXT NOT NULL,
        title TEXT NOT NULL,
        raw_notes TEXT NOT NULL,
        extracted_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, id)
      )`,
      "CREATE INDEX tutor_sessions_created_idx ON tutor_sessions(user_id, created_at DESC)",
      `CREATE TABLE course_progress (
        user_id TEXT NOT NULL,
        lesson_id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        PRIMARY KEY (user_id, lesson_id)
      )`,
      "CREATE INDEX course_progress_course_idx ON course_progress(user_id, course_id)",
      `CREATE TABLE known_words (
        user_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        word TEXT NOT NULL,
        reading TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('tap', 'review')),
        known_at TEXT NOT NULL,
        PRIMARY KEY (user_id, lane, word, reading)
      )`,
      `CREATE TABLE saved_words (
        user_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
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
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, card_id)
      )`,
      "CREATE UNIQUE INDEX saved_words_word_unique ON saved_words(user_id, lane, word, reading)",
      `CREATE TABLE saved_lines (
        user_id TEXT NOT NULL,
        clip_id TEXT NOT NULL,
        line_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        text TEXT NOT NULL,
        english TEXT NOT NULL DEFAULT '',
        clip_audio_ref TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, clip_id, line_id)
      )`,
      `CREATE TABLE graph_progress (
        user_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        mastery INTEGER NOT NULL DEFAULT 0 CHECK (mastery BETWEEN 0 AND 3),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, node_id)
      )`,
      `CREATE TABLE bite_history (
        user_id TEXT NOT NULL,
        bite_id TEXT NOT NULL,
        day TEXT NOT NULL,
        lane TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        feedback TEXT CHECK (feedback IN ('again', 'boring', 'too_hard')),
        PRIMARY KEY (user_id, bite_id, day)
      )`,
      `CREATE TABLE solo_days (
        user_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        day TEXT NOT NULL,
        bites TEXT NOT NULL,
        PRIMARY KEY (user_id, lane, day)
      )`,
      // Cantonese and Mandarin also stay in ear_cards, where older clients read them. The triggers keep the two tables in step.
      `CREATE TABLE card_texts (
        user_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        lang TEXT NOT NULL,
        text TEXT NOT NULL,
        reading TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        audio_ref TEXT,
        PRIMARY KEY (user_id, card_id, lang),
        FOREIGN KEY (user_id, card_id) REFERENCES ear_cards(user_id, id) ON DELETE CASCADE
      ) WITHOUT ROWID`,
      `CREATE TRIGGER ear_cards_text_insert AFTER INSERT ON ear_cards BEGIN${copyCardTexts} END`,
      `CREATE TRIGGER ear_cards_text_update
       AFTER UPDATE OF canto_trad, canto_jyutping, mando_trad, mando_pinyin ON ear_cards BEGIN${copyCardTexts} END`,
      `CREATE TRIGGER card_texts_insert AFTER INSERT ON card_texts BEGIN${copyToCard} END`,
      `CREATE TRIGGER card_texts_update AFTER UPDATE OF text, reading ON card_texts BEGIN${copyToCard} END`,
      `CREATE TRIGGER card_texts_delete AFTER DELETE ON card_texts BEGIN
        UPDATE ear_cards SET canto_trad = '', canto_jyutping = ''
          WHERE OLD.lang = 'cantonese' AND user_id = OLD.user_id AND id = OLD.card_id AND canto_trad != '';
        UPDATE ear_cards SET mando_trad = '', mando_pinyin = ''
          WHERE OLD.lang = 'mandarin' AND user_id = OLD.user_id AND id = OLD.card_id AND mando_trad != '';
      END`,
      `CREATE TRIGGER card_texts_key BEFORE UPDATE ON card_texts
       WHEN OLD.user_id != NEW.user_id OR OLD.card_id != NEW.card_id OR OLD.lang != NEW.lang
       BEGIN SELECT RAISE(ABORT, 'Insert a new card text instead'); END`,
      `CREATE TABLE tables (
        id TEXT NOT NULL PRIMARY KEY,
        name TEXT NOT NULL,
        tz TEXT NOT NULL,
        invite_hash TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE table_members (
        table_id TEXT NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        seat INTEGER NOT NULL CHECK (seat BETWEEN 1 AND ${TABLE_SEATS}),
        display_name TEXT NOT NULL,
        avatar_id TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (table_id, user_id),
        UNIQUE (table_id, seat)
      )`,
      "CREATE INDEX table_members_user_idx ON table_members(user_id, joined_at)",
      `CREATE TABLE table_bites (
        table_id TEXT NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        slot INTEGER NOT NULL,
        bite_id TEXT NOT NULL,
        title TEXT NOT NULL,
        PRIMARY KEY (table_id, day, slot)
      )`,
      `CREATE TABLE table_completions (
        table_id TEXT NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        slot INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        score REAL,
        completed_at TEXT NOT NULL,
        PRIMARY KEY (table_id, day, slot, user_id)
      )`,
      "CREATE INDEX table_completions_user_idx ON table_completions(user_id)",
      // `reset_at` is set once a test account was emptied, so a family table copied later does not seat it again.
      "CREATE TABLE migrated_users (user_id TEXT NOT NULL PRIMARY KEY, migrated_at TEXT NOT NULL, reset_at TEXT)",
      "CREATE TABLE migrated_tables (table_id TEXT NOT NULL PRIMARY KEY, migrated_at TEXT NOT NULL)",
      // Family tables a copied learner belongs to that are still only in their old objects.
      "CREATE TABLE pending_tables (user_id TEXT NOT NULL, table_id TEXT NOT NULL, PRIMARY KEY (user_id, table_id))",
      // Old rows that these tables refused. The sealed old object still has each one.
      "CREATE TABLE migration_skips (user_id TEXT NOT NULL, table_name TEXT NOT NULL, reason TEXT NOT NULL, recorded_at TEXT NOT NULL)",
      "CREATE INDEX migration_skips_user_idx ON migration_skips(user_id, table_name)",
    ],
  },
  {
    // The old bands stay in level_profiles. `readLevels` turns them into lines when a learner has none here,
    // which also covers someone whose rows are still in their old object or a backup.
    id: 2,
    name: "level_lines",
    statements: [
      `CREATE TABLE level_lines (
        user_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        line TEXT NOT NULL CHECK (line IN ('ear', 'mouth', 'tune', 'eyes')),
        level INTEGER NOT NULL CHECK (level BETWEEN 0 AND 6),
        source TEXT NOT NULL CHECK (source IN ('measured', 'told', 'unknown')),
        note TEXT NOT NULL DEFAULT '',
        changed_day TEXT NOT NULL DEFAULT '',
        next_level INTEGER CHECK (next_level BETWEEN 0 AND 6),
        next_day TEXT,
        reach_day TEXT,
        floor_day TEXT,
        revisit TEXT NOT NULL DEFAULT '[]',
        mixed_until TEXT,
        PRIMARY KEY (user_id, lane, line)
      )`,
      `CREATE TABLE level_checks (
        user_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        player TEXT NOT NULL CHECK (player IN ('adult', 'child', 'several')),
        background TEXT NOT NULL CHECK (background IN ('a_lot', 'a_little', 'none', 'unasked')),
        speaks_other INTEGER NOT NULL DEFAULT 0,
        day TEXT NOT NULL,
        PRIMARY KEY (user_id, lane)
      )`,
      `CREATE TABLE level_events (
        user_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        lane TEXT NOT NULL,
        line TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('reach', 'floor', 'said_back', 'too_easy', 'too_hard', 'moved', 'mixed')),
        level INTEGER NOT NULL,
        item TEXT NOT NULL DEFAULT '',
        hit INTEGER NOT NULL DEFAULT 1,
        day TEXT NOT NULL,
        PRIMARY KEY (user_id, seq)
      )`,
      "CREATE INDEX level_events_line_idx ON level_events(user_id, lane, line, seq)",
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
