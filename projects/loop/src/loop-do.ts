import { sqliteObject } from '@cozy/app/worker';
import { launch } from './films.ts';

export interface Env {
  ASSETS: Fetcher;
  LOOP: DurableObjectNamespace<LoopDO>;
  OPENAI_API_KEY?: string;
}

export const LIMITS = { films: 200, mediaBytes: 100 * 1024 * 1024, views: 20_000, notes: 1_000 };
const ENOUGH_UNSEEN = 68;
const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

export type MediaKind = 'image' | 'voice';
export type Reaction = { id: string; kind: 'watch'; value: number } | { id: string; kind: 'liked' | 'saved'; value: boolean };
type View = { clip: string; watched: number | null; liked: number; saved: number };
type Past = View & { film: string | null };
type Reservation = { state: 'enough' | 'busy' | 'ready'; history: Past[]; notes: string[] };

const upsert = (column: 'watched' | 'liked' | 'saved', value: string) => `
  INSERT INTO loop_views (viewer, clip, updated, ${column}) VALUES (?, ?, ?, ?)
  ON CONFLICT (viewer, clip) DO UPDATE SET updated = excluded.updated, ${column} = ${value}`;
const reactions = {
  watch: upsert('watched', 'max(coalesce(watched, 0), excluded.watched)'),
  liked: upsert('liked', 'excluded.liked'),
  saved: upsert('saved', 'excluded.saved'),
};

/** Every reaction, note and generated film. It never calls OpenAI, so a slow film cannot hold up the feed. */
export class LoopDO extends sqliteObject<Env>({
  schema: `
    CREATE TABLE loop_films (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, film TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX loop_pool ON loop_films (owner, created DESC);
    CREATE TABLE loop_media (
      clip TEXT NOT NULL REFERENCES loop_films (id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('image', 'voice')),
      size INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (clip, kind)
    );
    CREATE INDEX loop_media_sizes ON loop_media (clip, size);
    CREATE TABLE loop_views (
      viewer TEXT NOT NULL, clip TEXT NOT NULL, watched INTEGER,
      liked INTEGER NOT NULL DEFAULT 0, saved INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL, PRIMARY KEY (viewer, clip)
    );
    CREATE INDEX loop_recent ON loop_views (viewer, updated DESC);
    CREATE INDEX loop_counts ON loop_views (clip, liked, saved) WHERE liked = 1 OR saved = 1;
    CREATE TABLE loop_notes (
      id INTEGER PRIMARY KEY, viewer TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX loop_last_notes ON loop_notes (viewer, id DESC);
    CREATE TABLE loop_jobs (
      id INTEGER PRIMARY KEY, viewer TEXT NOT NULL, network TEXT NOT NULL, manual INTEGER NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX loop_job_time ON loop_jobs (created);
  `,
}) {
  protected limits = LIMITS;
  /** Rows in loop_views, counted once each time the object wakes, because counting reads every row. */
  protected views?: number;

  #assertSingleton() {
    if (!this.ctx.id.equals(this.env.LOOP.idFromName('singleton'))) throw new Error('Not the Loop object.');
  }

  /** The generated films this viewer may see, their own reactions (latest first) and everyone's totals. */
  library(viewer: string, share: string | null) {
    this.#assertSingleton();
    const films = this.db.query<{ id: string; film: string }>(`
      SELECT f.id, f.film FROM loop_films f LEFT JOIN loop_views v ON v.clip = f.id AND v.viewer = ?1
      WHERE f.owner = ?1 OR v.liked = 1 OR v.saved = 1 OR f.id = ?2
      ORDER BY f.id IS ?2 DESC, coalesce(v.liked, 0) + coalesce(v.saved, 0) > 0 DESC, v.watched IS NULL DESC, f.created DESC
      LIMIT 100`, viewer, share).toArray();
    const views = this.db.query<View>(`
      SELECT clip, watched, liked, saved FROM loop_views WHERE viewer = ? ORDER BY updated DESC LIMIT 500`, viewer).toArray();
    const totals = this.db.query<{ clip: string; likes: number; saves: number }>(`
      SELECT clip, sum(liked) AS likes, sum(saved) AS saves FROM loop_views
      WHERE liked = 1 OR saved = 1 GROUP BY clip`).toArray();
    return { films, views, totals };
  }

  /** False when the film does not exist, or no longer does. */
  react(viewer: string, { id, kind, value }: Reaction, now = Date.now()) {
    this.#assertSingleton();
    return this.db.transaction(() => {
      if (!launch.has(id) && !this.#exists('SELECT 1 FROM loop_films WHERE id = ?', id)) return false;
      const known = this.#exists('SELECT 1 FROM loop_views WHERE viewer = ? AND clip = ?', viewer, id);
      this.db.query(reactions[kind], viewer, id, now, Number(value));
      if (!known) this.#trimViews();
      return true;
    });
  }

  /**
   * Takes one generation slot, or says why not. The whole check runs in one synchronous transaction, so two
   * requests cannot take the same slot.
   */
  reserve(viewer: string, note: string | null, network: string, now = Date.now()): Reservation {
    this.#assertSingleton();
    return this.db.transaction(() => {
      if (note === null && this.#hasEnough(viewer)) return { state: 'enough', history: [], notes: [] };
      const manual = note === null ? 0 : 1;
      this.db.query('DELETE FROM loop_jobs WHERE created <= ?', now - DAY);
      const used = this.db.query<Record<string, number>>(`
        SELECT count(*) AS total,
          count(*) FILTER (WHERE manual = ?1) AS same_kind,
          count(*) FILTER (WHERE created > ?4) AS last_minute,
          count(*) FILTER (WHERE network = ?2) AS network_total,
          count(*) FILTER (WHERE network = ?2 AND created > ?4) AS network_last_minute,
          count(*) FILTER (WHERE viewer = ?3 AND manual = ?1 AND created > ?5) AS viewer_just_now,
          count(*) FILTER (WHERE viewer = ?3 AND created > ?6) AS viewer_last_hour
        FROM loop_jobs`, manual, network, viewer, now - MINUTE, now - 7 * SECOND, now - HOUR).one();
      if (used.total >= 300 || used.same_kind >= 220 || used.last_minute >= 12 ||
          used.network_total >= 120 || used.network_last_minute >= 8 ||
          used.viewer_just_now > 0 || used.viewer_last_hour >= 60) {
        return { state: 'busy', history: [], notes: [] };
      }
      this.db.query('INSERT INTO loop_jobs (viewer, network, manual, created) VALUES (?, ?, ?, ?)', viewer, network, manual, now);
      if (note !== null) {
        const { id } = this.db.query<{ id: number }>(
          'INSERT INTO loop_notes (viewer, note, created) VALUES (?, ?, ?) RETURNING id', viewer, note, now).one();
        this.db.query('DELETE FROM loop_notes WHERE id <= ?', id - this.limits.notes);
      }
      const history = this.db.query<Past>(`
        SELECT v.clip, v.watched, v.liked, v.saved, f.film FROM loop_views v LEFT JOIN loop_films f ON f.id = v.clip
        WHERE v.viewer = ? ORDER BY v.updated DESC LIMIT 80`, viewer).toArray();
      const notes = this.db.query<{ note: string }>(
        'SELECT note FROM loop_notes WHERE viewer = ? ORDER BY id DESC LIMIT 12', viewer).toArray();
      return { state: 'ready', history, notes: notes.reverse().map((row) => row.note) };
    });
  }

  save(viewer: string, id: string, film: string, media: Partial<Record<MediaKind, ArrayBuffer>>, now = Date.now()) {
    this.#assertSingleton();
    this.db.transaction(() => {
      this.db.query('INSERT INTO loop_films (id, owner, film, created) VALUES (?, ?, ?, ?)', id, viewer, film, now);
      for (const [kind, bytes] of Object.entries(media)) {
        this.db.query('INSERT INTO loop_media (clip, kind, size, bytes) VALUES (?, ?, ?, ?)', id, kind, bytes.byteLength, bytes);
      }
      this.#evictFilms(id);
    });
  }

  media(clip: string, kind: MediaKind) {
    this.#assertSingleton();
    return this.db.query<{ bytes: ArrayBuffer }>('SELECT bytes FROM loop_media WHERE clip = ? AND kind = ?', clip, kind)
      .toArray()[0]?.bytes ?? null;
  }

  #exists(sql: string, ...bindings: string[]) {
    return this.db.query(sql, ...bindings).toArray().length > 0;
  }

  /** Films are made ahead only for someone who has watched something and is running low. */
  #hasEnough(viewer: string) {
    if (!this.#exists('SELECT 1 FROM loop_views WHERE viewer = ? LIMIT 1', viewer)) return true;
    const seen = this.db.query<{ clip: string }>(
      'SELECT clip FROM loop_views WHERE viewer = ? AND watched IS NOT NULL', viewer).toArray();
    const { mine } = this.db.query<{ mine: number }>(`
      SELECT count(*) AS mine FROM loop_films f WHERE owner = ?1 AND NOT EXISTS (
        SELECT 1 FROM loop_views WHERE viewer = ?1 AND clip = f.id AND watched IS NOT NULL)`, viewer).one();
    return launch.size - seen.filter(({ clip }) => launch.has(clip)).length + mine >= ENOUGH_UNSEEN;
  }

  /**
   * Keeps generated films under both caps. The oldest film that nobody liked or saved goes first. Kept films go
   * only when nothing else is left, because the caps always win. The film just saved stays.
   */
  #evictFilms(added: string) {
    const films = this.db.query<{ id: string; size: number }>(`
      SELECT f.id, (SELECT coalesce(sum(size), 0) FROM loop_media WHERE clip = f.id) AS size FROM loop_films f
      ORDER BY f.id = ? DESC,
        EXISTS (SELECT 1 FROM loop_views v WHERE v.clip = f.id AND (v.liked = 1 OR v.saved = 1)) DESC,
        f.created DESC, f.rowid DESC`, added).toArray();
    let bytes = films.reduce((sum, { size }) => sum + size, 0);
    while (films.length > 1 && (films.length > this.limits.films || bytes > this.limits.mediaBytes)) {
      const oldest = films.pop();
      if (!oldest) break;
      bytes -= oldest.size;
      this.db.query('DELETE FROM loop_media WHERE clip = ?', oldest.id);
      this.db.query('DELETE FROM loop_views WHERE clip = ?', oldest.id);
      this.db.query('DELETE FROM loop_films WHERE id = ?', oldest.id);
      this.views = undefined;
    }
  }

  /** Anyone can add rows here without an account, so past the cap visitors' oldest plain views go first. */
  #trimViews() {
    this.views = this.views === undefined
      ? this.db.query<{ count: number }>('SELECT count(*) AS count FROM loop_views').one().count : this.views + 1;
    if (this.views <= this.limits.views) return;
    const surplus = this.views - Math.floor(this.limits.views * 0.9);
    this.db.query(`
      DELETE FROM loop_views WHERE rowid IN (
        SELECT rowid FROM loop_views ORDER BY viewer LIKE 'user:%', liked + saved > 0, updated LIMIT ?)`, surplus);
    this.views -= surplus;
  }
}
