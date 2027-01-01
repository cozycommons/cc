import pg from 'pg';
import { createHmac, randomUUID } from 'node:crypto';
import { writersRoom, stageFilms } from '../director.js';
import { illustrate, speak } from '../media.js';
import { brief, profile, rank } from '../taste.js';

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL, max: 3,
  connectionTimeoutMillis: 8000, statement_timeout: 5000
});
db.on('error', () => console.error('Feed connection interrupted'));

const validId = id => typeof id === 'string' && /^(loop\d{1,5}|[a-f0-9-]{36})$/.test(id);
const recent = async viewer => (await db.query(`
  SELECT film, watched, liked, saved FROM loop_views v JOIN loop_films f ON f.id=v.clip
  WHERE viewer=$1 ORDER BY updated DESC LIMIT 80`, [viewer])).rows;

async function library(viewer, share) {
  const { rows } = await db.query(`
    WITH candidates AS (
      SELECT f.*, v.liked, v.saved, v.watched, v.updated
      FROM loop_films f LEFT JOIN loop_views v ON v.clip=f.id AND v.viewer=$1
      WHERE ((f.owner IS NULL OR f.owner=$1) AND film ? 'world') OR v.liked OR v.saved OR f.id=$2
    ), chosen AS (
      (SELECT * FROM candidates WHERE liked OR saved OR id=$2)
      UNION
      (SELECT * FROM candidates ORDER BY watched IS NULL DESC, updated ASC NULLS FIRST,
         created DESC, length(id), id LIMIT 100)
    )
    SELECT id, film, owner IS NOT NULL AS personal, liked, saved, watched,
      (SELECT count(*)::int FROM loop_views WHERE clip=id AND liked) AS likes,
      (SELECT count(*)::int FROM loop_views WHERE clip=id AND saved) AS saves
    FROM chosen ORDER BY updated DESC NULLS LAST, created DESC, length(id), id`,
  [viewer, validId(share) ? share : null]);
  const history = await recent(viewer);
  const films = rows.map(({ film, ...state }) => ({ ...film, ...state }));
  const unseen = films.filter(f => f.world && f.watched == null);
  return {
    feed: history.length ? rank(unseen, profile(history)) : unseen,
    previous: films.filter(f => f.watched != null || !f.world),
    shared: films.find(f => f.id === share)
  };
}

async function react(viewer, { id, kind, value }) {
  if (!validId(id)) return false;
  if (kind === 'watch' && Number.isInteger(value) && value >= 0 && value <= 72000) {
    await db.query(`
      INSERT INTO loop_views(viewer,clip,watched) SELECT $1,id,$3 FROM loop_films WHERE id=$2
      ON CONFLICT(viewer,clip) DO UPDATE SET updated=now(),
      watched=greatest(loop_views.watched,excluded.watched)`, [viewer, id, value]);
    return true;
  }
  if ((kind !== 'liked' && kind !== 'saved') || typeof value !== 'boolean') return false;
  await db.query(`
    INSERT INTO loop_views(viewer,clip,${kind}) SELECT $1,id,$3 FROM loop_films WHERE id=$2
    ON CONFLICT(viewer,clip) DO UPDATE SET updated=now(), ${kind}=excluded.${kind}`,
  [viewer, id, value]);
  return true;
}

// Reserve a bounded generation slot atomically, without holding a connection during inference.
async function reserve(viewer, manual, network) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('loop_jobs'))");
    const result = await client.query(`
      INSERT INTO loop_jobs(viewer,manual,network)
      SELECT $1,$2,$3 FROM loop_jobs WHERE created > now() - interval '24 hours'
      HAVING count(*) < 300 AND count(*) FILTER (WHERE manual=$2) < 220
        AND count(*) FILTER (WHERE created > now() - interval '1 minute') < 12
        AND count(*) FILTER (WHERE network=$3) < 120
        AND count(*) FILTER (WHERE network=$3 AND created > now() - interval '1 minute') < 8
        AND count(*) FILTER (WHERE viewer=$1 AND manual=$2 AND created > now() - interval '7 seconds') = 0
        AND count(*) FILTER (WHERE viewer=$1 AND created > now() - interval '1 hour') < 60`,
    [viewer, manual, network]);
    await client.query('COMMIT');
    return result.rowCount > 0;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function replenish(viewer, note, network) {
  const history = await recent(viewer);
  if (!note) {
    const { rows } = await db.query(`
      SELECT count(*)::int AS available FROM loop_films f
      WHERE (owner IS NULL OR owner=$1) AND film ? 'world' AND NOT EXISTS (
        SELECT 1 FROM loop_views WHERE viewer=$1 AND clip=f.id AND watched IS NOT NULL
      )`, [viewer]);
    if (!history.length || rows[0].available >= 68) return { films: [] };
  }
  if (!await reserve(viewer, Boolean(note), network)) return { films: [], busy: true };
  if (note) {
    await db.query('INSERT INTO loop_notes(viewer,note) VALUES($1,$2)', [viewer,note]);
  }
  const notes = await db.query('SELECT note FROM loop_notes WHERE viewer=$1 ORDER BY created DESC LIMIT 12', [viewer]);
  const feedback = notes.rows.reverse().map(row => row.note);
  const theme = {
    ...brief(profile(history)),
    avoidRepeating: history.slice(0,15).map(row => row.film.title)
  };
  const films = await writersRoom(feedback, theme, Boolean(note));
  if (!films.length) return { films: [], delayed: true };
  const staging = stageFilms(films.filter(film => film.render === 'simulation')).catch(() => {});
  const batch = await Promise.all(films.map(async film => {
    const needsArt = film.render === 'cinematic' || film.cutaways.length > 0;
    const [image, audio] = await Promise.all([
      needsArt ? illustrate(film).catch(() => null) : null,
      speak(film).catch(() => null),
      film.render === 'simulation' ? staging : null
    ]);
    if (needsArt && !image) return null;
    const id = randomUUID();
    const data = { ...film, photo: !!image, narrated: !!audio };
    await db.query(`
      WITH saved AS (
        INSERT INTO loop_films(owner,id,film) VALUES($1,$2,$3) RETURNING id
      )
      INSERT INTO loop_media(clip,image,voice) SELECT id,$4,$5 FROM saved`,
    [viewer, id, data, image, audio]);
    return { ...data, id };
  }));
  const ready = batch.filter(Boolean);
  return { films: ready.map(film => ({ ...film, personal: true })), delayed: !ready.length };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const cookie = req.cookies?.loop_viewer;
  const viewer = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(cookie) ? cookie : randomUUID();
  if (viewer !== cookie) {
    res.setHeader('Set-Cookie', 'loop_viewer=' + viewer + '; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=31536000');
  }
  if (!process.env.DATABASE_URL) return res.status(503).json({ error: 'No database' });
  try {
    if (req.method === 'GET' && (req.query?.image || req.query?.voice)) {
      const image = !!req.query.image;
      const id = req.query.image || req.query.voice;
      if (!validId(id)) return res.status(400).end();
      const { rows } = await db.query('SELECT ' + (image ? 'image' : 'voice') + ' AS media FROM loop_media WHERE clip=$1', [id]);
      if (!rows[0]?.media) return res.status(404).end();
      res.setHeader('Content-Type', image ? 'image/jpeg' : 'audio/wav');
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      return res.end(rows[0].media);
    }
    if (req.method === 'GET') return res.json(await library(viewer, req.query?.clip));
    if (req.method !== 'POST') return res.status(405).end();
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return res.status(415).end();
    const { kind, note } = req.body ?? {};
    if (kind === 'generate' && (note === undefined || (typeof note === 'string' && note.trim() && note.length <= 240))) {
      if (!process.env.OPENAI_API_KEY?.trim()) return res.status(503).json({ error: 'Generation unavailable' });
      const address = process.env.VERCEL ? req.headers['x-vercel-forwarded-for'] : req.socket.remoteAddress;
      const network = createHmac('sha256', process.env.DATABASE_URL).update('loop:' + (address || 'unknown')).digest('hex');
      return res.json(await replenish(viewer, note?.trim(), network));
    }
    if (!await react(viewer, req.body ?? {})) return res.status(400).end();
    res.json({ ok: true });
  } catch (error) {
    console.error('Feed request failed', error.code ?? error.name);
    res.status(503).json({ error: 'Try again shortly' });
  }
}
