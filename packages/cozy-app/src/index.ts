export type UserId = string & { readonly __brand: 'UserId' };

export interface AppUser {
  id: UserId;
  role: 'member' | 'contributor' | 'owner';
}

export interface ActionContext {
  user: AppUser;
  caller: 'browser' | 'mcp';
  state: DurableObjectState;
  db: {
    query<Row extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      statement: string,
      ...bindings: SqlStorageValue[]
    ): SqlStorageCursor<Row>;
    transaction<T>(callback: () => T extends PromiseLike<unknown> ? never : T): T;
  };
}

interface Schema {
  safeParse(data: unknown): { success: true; data: unknown } | { success: false };
}

type Parsed<S extends Schema> = Extract<ReturnType<S['safeParse']>, { success: true }>['data'];

export interface Action<S extends Schema = Schema, Result = unknown> {
  input: S;
  roles?: readonly AppUser['role'][];
  mcp?: { description: string; example?: Record<string, unknown> };
  run(context: ActionContext, input: Parsed<S>): Result;
}

export function action<S extends Schema, Result>(definition: Action<S, Result>) {
  return definition;
}

export interface App {
  name: string;
  scope?: 'singleton' | 'user';
  schema?: string;
  migrations?: readonly string[];
  actions: Record<string, Action>;
}

export function defineApp<const T extends App>(app: T): T & { scope: 'singleton' | 'user' } {
  if (!/^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$/.test(app.name)) {
    throw new Error('Invalid Cozy App slug');
  }
  const scope = app.scope ?? 'singleton';
  if (scope !== 'user' && scope !== 'singleton') {
    throw new Error('Invalid Cozy App scope');
  }
  for (const name of Object.keys(app.actions)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || name in Object.prototype || name === 'then') {
      throw new Error(`Invalid Cozy action name: ${name}`);
    }
  }
  return { ...app, scope };
}
