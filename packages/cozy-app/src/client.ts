import type { Action, App } from './index.ts';

type ClientInput<A extends Action> =
  A['input'] extends { '~standard': { types?: { input: infer Input } } }
    ? Input
    : Parameters<A['run']>[1];

export type Client<T extends App> = {
  [K in keyof T['actions']]: (input: ClientInput<T['actions'][K]>) => Promise<Awaited<ReturnType<T['actions'][K]['run']>>>;
};

export class ActionError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Cozy action failed (HTTP ${status})`);
    this.status = status;
  }
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export function createClient<T extends App>(fetcher?: Fetcher): Client<T>;
export function createClient(fetcher?: Fetcher) {
  return new Proxy({}, {
    get(target, name) {
      if (typeof name !== 'string' || name === 'then') return undefined;
      if (name in target) return Reflect.get(target, name);
      return async (input: unknown) => {
        const response = await (fetcher ?? globalThis.fetch)(`/api/actions/${encodeURIComponent(name)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        if (!response.ok) throw new ActionError(response.status);
        return response.json();
      };
    },
  });
}
