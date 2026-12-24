export const POOL_LIMIT = 4;

type Entry =
  | { kind: "loading"; controller: AbortController }
  | { kind: "ready"; url: string }
  | { kind: "failed" };

export class BlobPool {
  private readonly entries = new Map<string, Entry>();
  private wanted: string[] = [];
  private readonly load: (path: string, signal: AbortSignal) => Promise<Blob>;
  private readonly onChange: () => void;

  constructor(load: (path: string, signal: AbortSignal) => Promise<Blob>, onChange: () => void) {
    this.load = load;
    this.onChange = onChange;
  }

  get size(): number {
    return this.entries.size;
  }

  url(path: string): string | undefined {
    const entry = this.entries.get(path);
    return entry?.kind === "ready" ? entry.url : undefined;
  }

  failed(path: string): boolean {
    return this.entries.get(path)?.kind === "failed";
  }

  want(paths: readonly string[]): void {
    this.wanted = [...new Set(paths)].slice(0, POOL_LIMIT);
    for (const [path, entry] of this.entries) {
      if (this.wanted.includes(path)) continue;
      this.entries.delete(path);
      if (entry.kind === "loading") entry.controller.abort();
      if (entry.kind === "ready") URL.revokeObjectURL(entry.url);
    }
    this.fill();
  }

  retry(path: string): void {
    if (!this.failed(path)) return;
    this.entries.delete(path);
    this.fill();
    this.onChange();
  }

  private fill(): void {
    for (const path of this.wanted) {
      const loading = [...this.entries.values()].filter((entry) => entry.kind === "loading").length;
      const firstIsLoading = this.entries.get(this.wanted[0])?.kind === "loading";
      if (loading >= (firstIsLoading ? 1 : 2)) return;
      if (!this.entries.has(path)) this.start(path);
    }
  }

  private start(path: string): void {
    const controller = new AbortController();
    const entry: Entry = { kind: "loading", controller };
    this.entries.set(path, entry);
    const settle = (next: () => Entry) => {
      if (this.entries.get(path) !== entry) return;
      this.entries.set(path, next());
      this.fill();
      this.onChange();
    };
    this.load(path, controller.signal).then(
      (blob) => settle(() => ({ kind: "ready", url: URL.createObjectURL(blob) })),
      () => settle(() => ({ kind: "failed" })),
    );
  }
}
