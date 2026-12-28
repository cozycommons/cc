import library from '../library.json';

export type Film = {
  title: string;
  track: string;
  world: string;
  lead: string;
  render: string;
  shotMs: number;
  shots: unknown[][];
  cutaways?: number[];
};

/** The bundled films, whose art and narration are static assets. Only viewers' reactions to them are stored. */
export const launch = new Map<string, Film & { id: string }>(library.map((film) => [film.id, film]));

export const isClip = (id: unknown): id is string =>
  typeof id === 'string' && /^(loop\d{1,5}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(id);
