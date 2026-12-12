import pg from 'pg';
import films from './library.json' with { type: 'json' };
import { validFilm } from './director.js';

if (!process.env.DATABASE_URL || films.length < 50 || !films.every(validFilm)) {
  throw Error('Check DATABASE_URL and the launch library');
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query(`
    CREATE TABLE IF NOT EXISTS loop_films (
      id text PRIMARY KEY, owner uuid, film jsonb NOT NULL, created timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS loop_media (
      clip text PRIMARY KEY REFERENCES loop_films(id) ON DELETE CASCADE, image bytea, voice bytea
    );
    CREATE INDEX IF NOT EXISTS loop_pool ON loop_films(owner, created DESC);
    CREATE TABLE IF NOT EXISTS loop_views (
      viewer uuid NOT NULL, clip text REFERENCES loop_films(id), watched integer,
      liked boolean NOT NULL DEFAULT false, saved boolean NOT NULL DEFAULT false,
      updated timestamptz DEFAULT now(), PRIMARY KEY(viewer, clip)
    );
    CREATE INDEX IF NOT EXISTS loop_counts ON loop_views(clip) WHERE liked OR saved;
    CREATE TABLE IF NOT EXISTS loop_notes (
      viewer uuid NOT NULL, note text NOT NULL, created timestamptz DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS loop_last_notes ON loop_notes(viewer, created DESC);
    CREATE TABLE IF NOT EXISTS loop_jobs (
      viewer uuid NOT NULL, manual boolean NOT NULL, created timestamptz DEFAULT now()
    );
    ALTER TABLE loop_jobs ADD COLUMN IF NOT EXISTS network text;
    CREATE INDEX IF NOT EXISTS loop_job_time ON loop_jobs(created);
  `);
  await db.query(`
    INSERT INTO loop_films(id,film)
    SELECT item->>'id', item - 'id' FROM jsonb_array_elements($1) item
    ON CONFLICT DO NOTHING`, [JSON.stringify(films)]);
  console.log('Library ready:', films.length);
} finally {
  await db.end();
}
