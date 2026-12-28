import { userId } from '@cozy/app/http';
import { sqliteObject } from '@cozy/app/worker';
import { MapleStore, schema, type Bridge } from '../src/storage.ts';

const owner = userId('10000000-0000-4000-8000-000000000001')!;
const account = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const line = (n: number, exp: number) => ({ date: '2026-12-01', map: `New ${n}`, exp, seconds: 60 });

/** The real store over many rows, answering with how many rows each call read and wrote. */
export class MapleDO extends sqliteObject<object>({ schema }) {
  #rows: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  readonly #store = new MapleStore({
    query: (sql, ...bindings) => {
      const cursor = this.db.query(sql, ...bindings);
      this.#rows.push(cursor);
      return cursor as never;
    },
    transaction: (callback) => this.db.transaction(callback),
  });

  #seed(runs: number, maps: number) {
    for (const [n, person] of [[1, owner], [2, owner], [3, '10000000-0000-4000-8000-000000000009']] as const) {
      this.db.query(`INSERT INTO maple_accounts VALUES (?, ?, 'x', ?, 'ccm_abcdefgh', '2026-01-01T00:00:00.000Z', NULL)`,
        account(n), person, String(n).repeat(64));
    }
    // Every other run belongs to the second account, and someone else has as many.
    for (const [every, person] of [[[1, 2], owner], [[3, 3], '10000000-0000-4000-8000-000000000009']] as const) {
      this.db.query(`WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
        INSERT INTO maple_exp_runs (account_id, owner_user_id, run_id, log_date, map, level, exp, seconds, mesos, received_at)
        SELECT iif(i % 2, ?2, ?3), ?4, printf('%064x', i), date('2020-01-01', '+' || (i / 20) || ' days'), 'Map ' || (i % ?5), 1 + i % 200,
          i * 7919 % 100000, 60 + i % 3600, i, '2026-01-01T00:00:00.000Z' FROM n`,
        runs, account(every[1]), account(every[0]), person, maps);
    }
    this.db.query(`INSERT INTO maple_usage VALUES (?, ?, '2026-01-01', 0, 0)`, owner, runs);
  }

  async fetch(request: Request) {
    const { call, runs = 0, maps = 1, times = 1 } = await request.json<{ call: string; runs?: number; maps?: number; times?: number }>();
    const bridge: Bridge = { id: account(1), label: 'x', owner };
    const now = Date.parse('2026-12-01T12:00:00Z');
    const batch = (exp: number) => ({ runs: Array.from({ length: 50 }, (_, n) => line(n, exp)) });
    const calls: Record<string, () => unknown> = {
      seed: () => this.#seed(runs, maps),
      runs: () => this.#store.runs({ owner }, { limit: 200, map: null, level: null }),
      accountRuns: () => this.#store.runs({ account: bridge.id }, { limit: 200, map: null, level: null }),
      rareRuns: () => this.#store.runs({ owner }, { limit: 200, map: 'None', level: null }),
      levelRuns: () => this.#store.runs({ owner }, { limit: 200, map: null, level: 7 }),
      summary: () => this.#store.summary({ owner }, null),
      accountSummary: () => this.#store.summary({ account: bridge.id }, null),
      levelSummary: () => this.#store.summary({ owner }, 7),
      insert: () => this.#store.ingest(bridge, batch(1), now),
      update: () => this.#store.ingest(bridge, batch(2), now),
      export: () => this.#store.export(owner, ''),
      delete: () => this.#store.deleteAccount(owner, account(1), now),
      nothing: () => null,
    };
    let result: any;
    for (let n = 0; n < times; n += 1) {
      this.#rows = [];
      result = calls[call]();
    }
    const total = (name: 'rowsRead' | 'rowsWritten') => this.#rows.reduce((sum, cursor) => sum + cursor[name], 0);
    return Response.json({
      read: total('rowsRead'), written: total('rowsWritten'), truncated: result?.truncated,
      length: (result?.maps ?? result?.accepted ?? result)?.length,
    });
  }
}

export default {
  fetch: (request, env) => env.MAPLE.get(env.MAPLE.idFromName('load')).fetch(request),
} satisfies ExportedHandler<{ MAPLE: DurableObjectNamespace<MapleDO> }>;
