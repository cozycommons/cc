import { createHmac } from 'node:crypto';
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
/** Well above fast swiping, and far below the 100,000 rows a day that Workers Free lets the whole account write. */
export const REACTIONS = { slotMs: 10 * MINUTE, perSlot: 300, perDay: 2_000 };

export type MediaKind = 'image' | 'voice';
export type Reaction = { id: string; kind: 'watch'; value: number } | { id: string; kind: 'liked' | 'saved'; value: boolean };
type View = { clip: string; watched: number | null; liked: number; saved: number };
type Past = View & { film: string | null };
type Reservation = { state: 'enough' | 'busy' | 'ready'; job: number; history: Past[]; notes: string[] };
const refuse = (state: 'enough' | 'busy'): Reservation => ({ state, job: 0, history: [], notes: [] });
export type Outcome = 'saved' | 'missing' | 'limited';

const upsert = (column: 'watched' | 'liked' | 'saved', value: string) => `
  INSERT INTO loop_views (viewer, clip, updated, ${column}) VALUES (?, ?, ?, ?)
  ON CONFLICT (viewer, clip) DO UPDATE SET updated = excluded.updated, ${column} = ${value}`;
const reactions = {
  watch: upsert('watched', 'max(coalesce(watched, 0), excluded.watched)'),
  liked: upsert('liked', 'excluded.liked'),
  saved: upsert('saved', 'excluded.saved'),
};

/**
 * Every reaction, note and generated film. It never calls OpenAI, so a slow film cannot hold up the feed.
 *
 * Workers Free allows the whole Cloudflare account 5 million SQLite row reads a day, so nothing a visitor can repeat
 * may read all of loop_views. Triggers keep its size and its likes per film up to date inside every write.
 */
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
    ) WITHOUT ROWID;
    CREATE INDEX idx_loop_views_clip ON loop_views (clip);
    CREATE TABLE loop_totals (
      clip TEXT PRIMARY KEY, likes INTEGER NOT NULL DEFAULT 0, saves INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE loop_meta (id INTEGER PRIMARY KEY CHECK (id = 1), views INTEGER NOT NULL, salt TEXT NOT NULL);
    INSERT INTO loop_meta (id, views, salt) VALUES (1, 0, hex(randomblob(32)));
    CREATE TRIGGER loop_view_added AFTER INSERT ON loop_views BEGIN
      UPDATE loop_meta SET views = views + 1 WHERE id = 1;
      INSERT INTO loop_totals (clip, likes, saves) SELECT NEW.clip, NEW.liked, NEW.saved WHERE NEW.liked + NEW.saved > 0
        ON CONFLICT (clip) DO UPDATE SET likes = likes + excluded.likes, saves = saves + excluded.saves;
    END;
    CREATE TRIGGER loop_view_changed AFTER UPDATE OF liked, saved ON loop_views
      WHEN NEW.liked <> OLD.liked OR NEW.saved <> OLD.saved BEGIN
      INSERT INTO loop_totals (clip, likes, saves) VALUES (NEW.clip, NEW.liked - OLD.liked, NEW.saved - OLD.saved)
        ON CONFLICT (clip) DO UPDATE SET likes = likes + excluded.likes, saves = saves + excluded.saves;
    END;
    CREATE TRIGGER loop_view_removed AFTER DELETE ON loop_views BEGIN
      UPDATE loop_meta SET views = views - 1 WHERE id = 1;
      UPDATE loop_totals SET likes = likes - OLD.liked, saves = saves - OLD.saved
        WHERE clip = OLD.clip AND OLD.liked + OLD.saved > 0;
    END;
    CREATE TABLE loop_rates (
      key TEXT PRIMARY KEY, slot INTEGER NOT NULL, used INTEGER NOT NULL, day INTEGER NOT NULL, today INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX loop_rate_days ON loop_rates (day);
    CREATE TABLE loop_notes (
      id INTEGER PRIMARY KEY, viewer TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX loop_last_notes ON loop_notes (viewer, id DESC);
    CREATE TABLE loop_jobs (
      id INTEGER PRIMARY KEY, viewer TEXT NOT NULL, network TEXT NOT NULL, manual INTEGER NOT NULL,
      created INTEGER NOT NULL, unspent INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX loop_job_time ON loop_jobs (created);
  `,
}) {
  protected limits = LIMITS;

  #assertSingleton() {
    if (!this.ctx.id.equals(this.env.LOOP.idFromName('singleton'))) throw new Error('Not the Loop object.');
  }

  /** The generated films this viewer may see, their own reactions (latest first) and everyone's totals. */
  library(viewer: string, share: string | null) {
    this.#assertSingleton();
    // Everything they liked or saved, however much that is, and up to 100 of their own films to recommend.
    const films = this.db.query<{ id: string; film: string }>(`
      SELECT id, film FROM loop_films WHERE id IN (
        SELECT clip FROM loop_views WHERE viewer = ?1 AND (liked = 1 OR saved = 1)
        UNION
        SELECT id FROM (
          SELECT f.id FROM loop_films f LEFT JOIN loop_views v ON v.viewer = ?1 AND v.clip = f.id
          WHERE f.owner = ?1 ORDER BY v.watched IS NULL DESC, f.created DESC LIMIT 100
        )
        UNION SELECT ?2
      ) ORDER BY created DESC`, viewer, share).toArray();
    const views = this.db.query<View>(`
      SELECT clip, watched, liked, saved FROM loop_views WHERE viewer = ? ORDER BY updated DESC`, viewer).toArray();
    const totals = this.db.query<{ clip: string; likes: number; saves: number }>(
      'SELECT clip, likes, saves FROM loop_totals').toArray();
    return { films, views, totals };
  }

  /**
   * A signed-in viewer has their own allowance. Visitors on one network share theirs, because a visitor can become
   * someone new by dropping a cookie. A film is missing if it never existed or has been evicted.
   */
  react(viewer: string, network: string, { id, kind, value }: Reaction, now = Date.now()): Outcome {
    this.#assertSingleton();
    return this.db.transaction(() => {
      if (!launch.has(id) && !this.#exists('SELECT 1 FROM loop_films WHERE id = ?', id)) return 'missing';
      if (!this.#allowReaction(viewer.startsWith('user:') ? viewer : this.#hash(network), now)) return 'limited';
      this.db.query(reactions[kind], viewer, id, now, Number(value));
      this.#trimViews();
      return 'saved';
    });
  }

  /**
   * Takes one generation slot, or says why not. The whole check runs in one synchronous transaction, so two
   * requests cannot take the same slot.
   */
  reserve(viewer: string, note: string | null, network: string, now = Date.now()): Reservation {
    this.#assertSingleton();
    return this.db.transaction(() => {
      if (note === null && this.#hasEnough(viewer)) return refuse('enough');
      const manual = note === null ? 0 : 1;
      const from = this.#hash(network);
      // A job that cost nothing counts only toward the bursts, so it is done after a minute.
      this.db.query('DELETE FROM loop_jobs WHERE created <= ? OR (unspent = 1 AND created <= ?)', now - DAY, now - MINUTE);
      const used = this.db.query<Record<string, number>>(`
        SELECT count(*) FILTER (WHERE unspent = 0) AS total,
          count(*) FILTER (WHERE unspent = 0 AND manual = ?1) AS same_kind,
          count(*) FILTER (WHERE created > ?4) AS last_minute,
          count(*) FILTER (WHERE unspent = 0 AND network = ?2) AS network_total,
          count(*) FILTER (WHERE network = ?2 AND created > ?4) AS network_last_minute,
          count(*) FILTER (WHERE viewer = ?3 AND manual = ?1 AND created > ?5) AS viewer_just_now,
          count(*) FILTER (WHERE unspent = 0 AND viewer = ?3 AND created > ?6) AS viewer_last_hour
        FROM loop_jobs`, manual, from, viewer, now - MINUTE, now - 7 * SECOND, now - HOUR).one();
      if (used.total >= 300 || used.same_kind >= 220 || used.last_minute >= 12 ||
          used.network_total >= 120 || used.network_last_minute >= 8 ||
          used.viewer_just_now > 0 || used.viewer_last_hour >= 60) return refuse('busy');
      const { job } = this.db.query<{ job: number }>(`
        INSERT INTO loop_jobs (viewer, network, manual, created) VALUES (?, ?, ?, ?) RETURNING id AS job`,
      viewer, from, manual, now).one();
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
      return { state: 'ready', job, history, notes: notes.reverse().map((row) => row.note) };
    });
  }

  /** OpenAI refused before making anything, so the job must not use up the day's films. */
  markUnspent(job: number) {
    this.#assertSingleton();
    this.db.query('UPDATE loop_jobs SET unspent = 1 WHERE id = ?', job);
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
    const seen = this.db.query<{ clip: string }>(
      'SELECT clip FROM loop_views WHERE viewer = ? AND watched IS NOT NULL', viewer).toArray();
    if (!seen.length) return true;
    const { mine } = this.db.query<{ mine: number }>(`
      SELECT count(*) AS mine FROM loop_films f WHERE owner = ?1 AND NOT EXISTS (
        SELECT 1 FROM loop_views WHERE viewer = ?1 AND clip = f.id AND watched IS NOT NULL)`, viewer).one();
    return launch.size - seen.filter(({ clip }) => launch.has(clip)).length + mine >= ENOUGH_UNSEEN;
  }

  /**
   * Keeps generated films under both caps. Films that nobody liked or saved go first, starting with those their owner
   * has already watched, oldest first. Kept films go only when nothing else is left, because the caps always win.
   * The film just saved stays.
   */
  #evictFilms(added: string) {
    const films = this.db.query<{ id: string; size: number }>(`
      SELECT f.id, (SELECT coalesce(sum(size), 0) FROM loop_media WHERE clip = f.id) AS size
      FROM loop_films f LEFT JOIN loop_totals t ON t.clip = f.id
        LEFT JOIN loop_views v ON v.viewer = f.owner AND v.clip = f.id
      ORDER BY f.id = ? DESC, coalesce(t.likes + t.saves, 0) > 0 DESC, v.watched IS NULL DESC, f.created DESC, f.rowid DESC`, added).toArray();
    let bytes = films.reduce((sum, { size }) => sum + size, 0);
    while (films.length > 1 && (films.length > this.limits.films || bytes > this.limits.mediaBytes)) {
      const oldest = films.pop();
      if (!oldest) break;
      bytes -= oldest.size;
      this.db.query('DELETE FROM loop_media WHERE clip = ?', oldest.id);
      this.db.query('DELETE FROM loop_views WHERE clip = ?', oldest.id);
      this.db.query('DELETE FROM loop_totals WHERE clip = ?', oldest.id);
      this.db.query('DELETE FROM loop_films WHERE id = ?', oldest.id);
    }
  }

  /** Anyone can add rows without an account, so past the cap visitors' oldest plain views go first. */
  #trimViews() {
    const { views } = this.db.query<{ views: number }>('SELECT views FROM loop_meta WHERE id = 1').one();
    if (views <= this.limits.views) return;
    // This reads the whole table, but clears a tenth of it, so it runs once in thousands of new reactions.
    this.db.query(`
      DELETE FROM loop_views WHERE (viewer, clip) IN (
        SELECT viewer, clip FROM loop_views ORDER BY viewer LIKE 'user:%', liked + saved > 0, updated LIMIT ?)`,
    views - Math.floor(this.limits.views * 0.9));
  }

  #allowReaction(key: string, now: number) {
    const slot = Math.floor(now / REACTIONS.slotMs), day = Math.floor(now / DAY);
    this.db.query('DELETE FROM loop_rates WHERE day < ?', day);
    const [rate] = this.db.query<{ slot: number; used: number; today: number }>(
      'SELECT slot, used, today FROM loop_rates WHERE key = ?', key).toArray();
    const used = rate?.slot === slot ? rate.used : 0, today = rate?.today ?? 0;
    if (used >= REACTIONS.perSlot || today >= REACTIONS.perDay) return false;
    this.db.query(`
      INSERT INTO loop_rates (key, slot, used, day, today) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET slot = excluded.slot, used = excluded.used, today = excluded.today`,
    key, slot, used + 1, day, today + 1);
    return true;
  }

  /** Limits need to tell networks apart, not to know them, so the address itself is never stored. */
  #hash(network: string) {
    const { salt } = this.db.query<{ salt: string }>('SELECT salt FROM loop_meta WHERE id = 1').one();
    return createHmac('sha256', salt).update(network).digest('hex');
  }
}
