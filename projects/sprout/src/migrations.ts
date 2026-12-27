import type { SproutStorage } from "./storage";

export interface SproutMigration {
  id: number;
  name: string;
  statements: readonly string[];
}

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
