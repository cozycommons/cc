// The real Worker and the real object, with limits a test can lower and calls only a test may make.
import library from '../library.json';
import worker from '../src/worker.ts';
import { LIMITS, LoopDO as RealLoopDO, type MediaKind } from '../src/loop-do.ts';

export default worker;

export class LoopDO extends RealLoopDO {
  clear() {
    for (const table of ['loop_media', 'loop_films', 'loop_views', 'loop_notes', 'loop_jobs']) this.db.query(`DELETE FROM ${table}`);
    this.views = undefined;
    this.setLimits({});
  }

  setLimits(limits: Partial<typeof LIMITS>) { this.limits = { ...LIMITS, ...limits }; }

  sql(statement: string, ...bindings: SqlStorageValue[]) { return this.db.query(statement, ...bindings).toArray(); }

  /** Several reservations in one call, so a test can set the clock without a round trip for each. */
  reserveMany(calls: [viewer: string, note: string | null, network: string, now: number][]) {
    return calls.map((call) => this.reserve(...call).state);
  }

  saveSized(viewer: string, id: string, media: Partial<Record<MediaKind, number>>, now: number) {
    const bytes = Object.fromEntries(Object.entries(media).map(([kind, size]) => [kind, new ArrayBuffer(size)]));
    this.save(viewer, id, JSON.stringify(library[2]), bytes, now);
  }
}
