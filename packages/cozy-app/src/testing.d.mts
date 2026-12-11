type Identity = { id: string; role: 'member' | 'contributor' | 'owner' } | null

export declare function startApp(options?: { root?: string; entry?: string }): Promise<{
  request(path: string, init?: RequestInit, user?: Identity): Promise<Response>
  action(name: string, input: unknown, user?: Identity): Promise<Response>
  close(): Promise<void>
}>
