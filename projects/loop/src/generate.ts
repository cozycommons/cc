import { singleton } from '@cozy/app/http';
import { Refused, stageFilms, writersRoom } from '../director.js';
import { illustrate, speak } from '../media.js';
import { brief, profile } from '../taste.js';
import { launch, type Film } from './films.ts';
import type { Env } from './loop-do.ts';

type Result = { films: object[]; busy?: true; delayed?: true };

/**
 * Makes one film. Every OpenAI call happens here in the stateless Worker, before and after two short calls to the
 * Durable Object. One film per request keeps the work of decoding its art inside the Workers Free CPU limit.
 */
export async function generate(env: Env, viewer: string, note: string | null, network: string): Promise<Result> {
  const loop = singleton(env.LOOP);
  const slot = await loop.reserve(viewer, note, network);
  if (slot.state === 'enough') return { films: [] };
  if (slot.state === 'busy') return { films: [], busy: true };

  const history = slot.history.flatMap(({ clip, film, ...signals }) => {
    const seen: Film | undefined = film === null ? launch.get(clip) : JSON.parse(film);
    return seen ? [{ film: seen, ...signals }] : [];
  });
  const theme = {
    ...brief(profile(history)),
    avoidRepeating: history.slice(0, 15).map(({ film }) => film.title),
  };
  let film: Film | undefined;
  try {
    film = await writersRoom(slot.notes, theme, note !== null);
  } catch (error) {
    // Only a refused first call is known to be free. After a timeout or a later failure, OpenAI may have charged.
    if (error instanceof Refused) await loop.markUnspent(slot.job);
    throw error;
  }
  if (!film) return { films: [], delayed: true };

  const needsArt = film.render === 'cinematic' || Boolean(film.cutaways?.length);
  const [image, voice] = await Promise.all([
    needsArt ? illustrate(film).catch(() => null) : null,
    speak(film).catch(() => null),
    film.render === 'simulation' ? stageFilms([film]).catch(() => {}) : null,
  ]);
  if (needsArt && !image) return { films: [], delayed: true };

  const id = crypto.randomUUID();
  const made = { ...film, photo: Boolean(image), narrated: Boolean(voice), voiceBytes: voice?.lengths };
  await loop.save(viewer, id, JSON.stringify(made), { ...(image && { image }), ...(voice && { voice: voice.bytes }) });
  return { films: [{ ...made, id, personal: true }] };
}
