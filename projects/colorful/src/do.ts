import { sqliteObject } from '@cozy/app/worker';
import { createColorfulRouter } from './router.ts';
import {
  ColorfulService,
  colorfulIndexes,
  colorfulSchema,
  type SqlStorageAdapter,
  type SqlValue,
} from './storage.ts';

export interface ColorfulEnv {
  ASSETS: Fetcher;
  COLORFUL: DurableObjectNamespace<ColorfulDO>;
  MIGRATION_TOKEN?: string;
}

export class ColorfulDO extends sqliteObject<ColorfulEnv>({
  schema: colorfulSchema,
  migrations: [...colorfulIndexes],
}) {
  private readonly handleRequest: (request: Request) => Promise<Response>;

  constructor(ctx: DurableObjectState, env: ColorfulEnv) {
    super(ctx, env);
    const db = this.db;
    const adapter: SqlStorageAdapter = {
      query<T extends Record<string, SqlValue>>(sql: string, ...bindings: SqlValue[]): T[] {
        return db.query<T>(sql, ...bindings).toArray();
      },
      transaction: db.transaction,
    };
    const service = new ColorfulService(adapter);
    this.handleRequest = createColorfulRouter(service);
  }

  fetch(request: Request): Promise<Response> {
    return this.handleRequest(request);
  }
}
