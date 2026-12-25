import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { FeedManifest, WatchClipV3 } from "../../../src/contracts/watch.ts";
import clipJson from "../../../tests/fixtures/clip.json";
import feedJson from "../../../tests/fixtures/feed.json";
import graphJson from "../../../tests/fixtures/graph.json";
import { clearFridgeDataCache, fetchFridgeJson, fetchOptionalFridgeJson } from "../fridgeData";
import { clearPublished } from "../graph/feed";
import { loadLineAudio } from "../speech/lineAudio";
import { DisplaySheet } from "../tone/DisplaySheet";
import { fetchFridgeBlob } from "../watch/fridgeBlob";
import { WatchView } from "../watch/WatchView";
import {
  clearOfflineLibraryRegistry,
  clearOfflinePack,
  clearPlayedClips,
  formatOfflineBytes,
  getOfflineSummary,
  isClipOffline,
  isLogicalOfflineKey,
  markClipPlayed,
  OFFLINE_CACHE_NAME,
  offlineCacheKey,
  putOfflineBlob,
  putOfflineJson,
  readOfflineBlob,
  readOfflineJson,
  registerOfflineLibrary,
  saveOfflineClips,
  selectClipsForOfflinePack,
  type OfflinePackEnv,
} from "./offlinePack";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

class MemoryCache {
  readonly store = new Map<string, Response>();

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    const hit = this.store.get(key);
    return hit ? hit.clone() : undefined;
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    this.store.set(key, response.clone());
  }

  async delete(request: RequestInfo | URL): Promise<boolean> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    return this.store.delete(key);
  }

  async keys(): Promise<readonly Request[]> {
    return [...this.store.keys()].map((url) => new Request(url));
  }
}

class MemoryCacheStorage {
  readonly caches = new Map<string, MemoryCache>();

  async open(cacheName: string): Promise<Cache> {
    let cache = this.caches.get(cacheName);
    if (!cache) {
      cache = new MemoryCache();
      this.caches.set(cacheName, cache);
    }
    return cache as unknown as Cache;
  }

  async delete(cacheName: string): Promise<boolean> {
    return this.caches.delete(cacheName);
  }

  async has(cacheName: string): Promise<boolean> {
    return this.caches.has(cacheName);
  }

  async keys(): Promise<string[]> {
    return [...this.caches.keys()];
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    for (const cache of this.caches.values()) {
      const hit = await cache.match(request);
      if (hit) return hit;
    }
    return undefined;
  }
}

const clipIds = ["clip-1", "clip-2", "clip-3", "clip-4", "clip-5", "clip-6", "clip-7"];
const rename = <T,>(value: T, id: string): T =>
  JSON.parse(JSON.stringify(value).replaceAll("egg-waffle-stand", id)) as T;
const multiFeed = FeedManifest.parse({
  ...feedJson,
  gluePacks: [],
  clips: clipIds.map((id) => rename(feedJson.clips[0], id)),
});
const makeClip = (id: string) => WatchClipV3.parse(rename(clipJson, id));

describe("offlinePack logical MediaRef keys", () => {
  test("keys cached media strictly by logical MediaRef and rejects signed URLs or unsafe paths", () => {
    const key = offlineCacheKey({ label: "sprout-watch-feed", path: "clips/clip-1/scene.mp4" });
    expect(key).toBe("https://sprout.offline/sprout-watch-feed/clips/clip-1/scene.mp4");
    expect(isLogicalOfflineKey(key)).toBe(true);

    expect(isLogicalOfflineKey("https://files.cozycommons.dev/fridge/c/secret-12h-token/feed.json")).toBe(false);
    expect(isLogicalOfflineKey("https://sprout.offline/sprout-watch-feed/feed.json?token=abc")).toBe(false);
    expect(isLogicalOfflineKey("https://sprout.offline/sprout-watch-feed/fridge/c/tok/feed.json")).toBe(false);

    expect(() =>
      offlineCacheKey({ label: "https://files.example/fridge/c/tok", path: "feed.json" }),
    ).toThrow("Invalid offline MediaRef label");
    expect(() =>
      offlineCacheKey({ label: "sprout-watch-feed", path: "clips/a/scene.mp4?sig=123" }),
    ).toThrow("Invalid offline MediaRef path");
    expect(() =>
      offlineCacheKey({ label: "sprout-watch-feed", path: "../secret.json" }),
    ).toThrow("Invalid offline MediaRef path");
    expect(() =>
      offlineCacheKey({ label: "sprout-watch-feed", path: "/etc/passwd" }),
    ).toThrow("Invalid offline MediaRef path");
  });
});

describe("offlinePack save, LRU cap, and offline fallback", () => {
  let cacheStorage: MemoryCacheStorage;
  let now: number;
  let env: OfflinePackEnv;

  beforeEach(() => {
    window.localStorage.clear();
    clearFridgeDataCache();
    clearPublished();
    clearOfflineLibraryRegistry();
    clearPlayedClips();
    cacheStorage = new MemoryCacheStorage();
    now = 1_700_000_000_000;
    env = {
      caches: cacheStorage as unknown as CacheStorage,
      storage: window.localStorage,
      now: () => now,
    };
    vi.stubGlobal("caches", cacheStorage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("saves next 5 unplayed clips (scene.mp4 + clip.json + per-line .m4a + manifests) under logical keys only", async () => {
    markClipPlayed("clip-1", env);

    const progressUpdates: { completed: number; total: number; bytes: number }[] = [];
    const result = await saveOfflineClips({
      libraryId: "lib-watch-1",
      label: "sprout-watch-feed",
      cards: multiFeed.clips,
      count: 5,
      fetchJson: async <T,>(_libId: string, path: string) => {
        if (path === "feed.json") return multiFeed as unknown as T;
        const id = path.split("/")[1];
        return makeClip(id) as unknown as T;
      },
      fetchOptionalJson: async (_libId: string, path: string) => {
        if (path === "graph.json") return graphJson;
        if (path === "bites.json") return null;
        return null;
      },
      fetchBlob: async (_libId: string, path: string) => {
        if (path.endsWith(".mp4")) return new Blob(["v".repeat(2048)], { type: "video/mp4" });
        return new Blob(["a".repeat(512)], { type: "audio/mp4" });
      },
      onProgress: (p) => progressUpdates.push({ completed: p.completedClips, total: p.totalClips, bytes: p.bytesDownloaded }),
      env,
    });

    // Skipped played clip-1 and saved clip-2..clip-6
    expect(result.savedClipIds).toEqual(["clip-2", "clip-3", "clip-4", "clip-5", "clip-6"]);
    expect(result.skippedClipIds).toEqual([]);
    expect(result.summary.clipCount).toBe(5);
    expect(result.summary.totalBytes).toBeGreaterThan(10_000);
    expect(progressUpdates.at(-1)?.completed).toBe(5);

    const cache = cacheStorage.caches.get(OFFLINE_CACHE_NAME);
    expect(cache).toBeTruthy();
    const keys = [...cache!.store.keys()];
    expect(keys.length).toBeGreaterThan(20);
    for (const key of keys) {
      expect(isLogicalOfflineKey(key), `unexpected cache key: ${key}`).toBe(true);
      expect(key).not.toMatch(/ticket|token|fridge\/c|\?/i);
    }

    // Core manifests and per-line .m4a files were stored
    expect(keys).toContain("https://sprout.offline/sprout-watch-feed/feed.json");
    expect(keys).toContain("https://sprout.offline/sprout-watch-feed/graph.json");
    expect(keys).toContain("https://sprout.offline/sprout-watch-feed/clips/clip-2/clip.json");
    expect(keys).toContain("https://sprout.offline/sprout-watch-feed/clips/clip-2/scene.mp4");
    expect(keys).toContain("https://sprout.offline/sprout-watch-feed/clips/clip-2/line-l1.m4a");
    expect(keys).toContain("https://sprout.offline/sprout-watch-feed/clips/clip-2/line-l2.m4a");
    expect(keys).toContain("https://sprout.offline/sprout-watch-feed/clips/clip-2/line-l3.m4a");

    // LocalStorage index also leaks zero signed tokens
    const rawIndex = window.localStorage.getItem("sprout:offline-pack:v1") ?? "";
    expect(rawIndex).not.toMatch(/ticket|token|fridge\/c/i);

    // Next selection skips already-offline clips and picks remaining unplayed clip-7 then played clip-1
    const nextBatch = selectClipsForOfflinePack(multiFeed.clips, { label: "sprout-watch-feed", count: 5, env });
    expect(nextBatch.map((c) => c.clipId)).toEqual(["clip-7", "clip-1"]);

    // Clear removes cache and index
    await clearOfflinePack(env);
    expect(getOfflineSummary(env)).toMatchObject({ clipCount: 0, totalBytes: 0 });
    expect(cacheStorage.caches.has(OFFLINE_CACHE_NAME)).toBe(false);
  });

  test("enforces hard storage cap with LRU eviction of whole clips", async () => {
    const cap = 42_000;
    const smallCapEnv: OfflinePackEnv = { ...env, maxBytes: cap };
    const fetchers = {
      fetchJson: async <T,>(_libId: string, path: string) => {
        if (path === "feed.json") return multiFeed as unknown as T;
        return makeClip(path.split("/")[1]) as unknown as T;
      },
      fetchOptionalJson: async () => null,
      fetchBlob: async (_libId: string, path: string) =>
        new Blob([path.endsWith(".mp4") ? "v".repeat(5000) : "a".repeat(400)], { type: "application/octet-stream" }),
    };

    // Save clip-1 and clip-2
    now = 1_000;
    await saveOfflineClips({
      libraryId: "lib-1",
      label: "sprout-watch-feed",
      cards: multiFeed.clips.slice(0, 1),
      count: 1,
      ...fetchers,
      env: smallCapEnv,
    });
    now = 2_000;
    await saveOfflineClips({
      libraryId: "lib-1",
      label: "sprout-watch-feed",
      cards: multiFeed.clips.slice(1, 2),
      count: 1,
      ...fetchers,
      env: smallCapEnv,
    });
    expect(isClipOffline("sprout-watch-feed", "clip-1", smallCapEnv)).toBe(true);
    expect(isClipOffline("sprout-watch-feed", "clip-2", smallCapEnv)).toBe(true);

    // Touch clip-1 so clip-2 becomes the least-recently-used clip!
    now = 5_000;
    const hit = await readOfflineBlob({ label: "sprout-watch-feed", path: "clips/clip-1/scene.mp4" }, smallCapEnv);
    expect(hit).not.toBeNull();

    // Save clip-3 -> exceeds 25 KB cap, must evict LRU clip-2 (not recently-used clip-1!)
    now = 6_000;
    await saveOfflineClips({
      libraryId: "lib-1",
      label: "sprout-watch-feed",
      cards: multiFeed.clips.slice(2, 3),
      count: 1,
      ...fetchers,
      env: smallCapEnv,
    });

    const summary = getOfflineSummary(smallCapEnv);
    expect(summary.totalBytes).toBeLessThanOrEqual(cap);
    expect(isClipOffline("sprout-watch-feed", "clip-1", smallCapEnv)).toBe(true);
    expect(isClipOffline("sprout-watch-feed", "clip-3", smallCapEnv)).toBe(true);
    expect(isClipOffline("sprout-watch-feed", "clip-2", smallCapEnv)).toBe(false);

    // All files of evicted clip-2 were purged from CacheStorage
    const cache = cacheStorage.caches.get(OFFLINE_CACHE_NAME)!;
    expect(cache.store.has("https://sprout.offline/sprout-watch-feed/clips/clip-2/scene.mp4")).toBe(false);
    expect(cache.store.has("https://sprout.offline/sprout-watch-feed/clips/clip-2/clip.json")).toBe(false);
    expect(cache.store.has("https://sprout.offline/sprout-watch-feed/clips/clip-2/line-l1.m4a")).toBe(false);

    // Single blob larger than cap is rejected cleanly without blowing cap
    const oversized = await putOfflineBlob(
      { label: "sprout-watch-feed", path: "clips/huge/scene.mp4" },
      new Blob(["x".repeat(cap + 1000)]),
      { env: smallCapEnv },
    );
    expect(oversized.stored).toBe(false);
    expect(getOfflineSummary(smallCapEnv).totalBytes).toBeLessThanOrEqual(cap);
  });

  test("transparent offline hit serves JSON, video blobs, and line audio with zero network calls when offline", async () => {
    const label = "sprout-watch-feed";
    const libraryId = "lib-offline-test";
    registerOfflineLibrary(libraryId, label);

    await putOfflineJson({ label, path: "feed.json" }, multiFeed);
    await putOfflineJson({ label, path: "graph.json" }, graphJson);
    await putOfflineBlob({ label, path: "clips/clip-1/scene.mp4" }, new Blob(["cached-mp4"], { type: "video/mp4" }));
    await putOfflineBlob({ label, path: "clips/clip-1/line-l1.m4a" }, new Blob(["cached-m4a"], { type: "audio/mp4" }));

    // Simulate airplane mode: every fetch call throws immediately
    const fetchSpy = vi.fn(async () => {
      throw new TypeError("Network offline");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const feedRes = await fetchFridgeJson<FeedManifest>(libraryId, "feed.json");
    expect(feedRes.data.clips).toHaveLength(clipIds.length);

    const graphRes = await fetchOptionalFridgeJson(libraryId, "graph.json");
    expect(graphRes).toEqual(graphJson);

    const blob = await fetchFridgeBlob(libraryId, "clips/clip-1/scene.mp4", new AbortController().signal);
    expect(blob.size).toBe("cached-mp4".length);
    expect(blob.type).toBe("video/mp4");

    const audioBuf = await loadLineAudio({ label, path: "clips/clip-1/line-l1.m4a" }, new AbortController().signal);
    expect(new TextDecoder().decode(audioBuf ?? undefined)).toBe("cached-m4a");

    // Zero network requests made!
    expect(fetchSpy).not.toHaveBeenCalled();

    // Cache miss still falls through to network and reports offline failure cleanly
    await expect(
      fetchFridgeBlob(libraryId, "clips/clip-99/scene.mp4", new AbortController().signal),
    ).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalled();
  });

  test("DisplaySheet saves 5 clips offline and WatchView plays cached clip offline with Offline ready badge", async () => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    Element.prototype.scrollIntoView ??= () => undefined;
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:offline-clip");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const signedBase = "https://files.example/fridge/c/secret-signed-12h-token/";
    const library = {
      library_id: "feed-lib-off",
      label: "sprout-watch-feed",
      kind: "media",
      entry: "",
      app: "sprout",
      member_count: 10,
      bytes: 1000,
      published_at: "2026-12-20T00:00:00Z",
    } as const;

    let offline = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (offline) throw new TypeError("Airplane mode");
        const url = String(input);
        if (url.endsWith("/ticket")) return Response.json({ base_url: signedBase, expires_at: "2099-01-01T00:00:00Z" });
        if (url.endsWith("/members")) return Response.json({ members: [{ path: "graph.json" }], next: null });
        if (url.endsWith("/feed.json")) return Response.json(multiFeed);
        if (url.endsWith("/graph.json")) return Response.json(graphJson);
        if (url.endsWith("/clip.json")) {
          const id = url.split("/").at(-2) ?? "clip-1";
          return Response.json(makeClip(id));
        }
        if (url.endsWith(".mp4")) return new Response("video-bytes");
        if (url.endsWith(".m4a")) return new Response("audio-bytes");
        return Response.json({ words: [], known: [], lines: [] });
      }),
    );

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DisplaySheet
          open
          surface="theater"
          lane="cantonese"
          opts={defaultUserPrefs.display_opts}
          readingMode={defaultUserPrefs.reading_mode}
          offline={{ feedLibrary: library, lane: "cantonese", kidsOnly: false, earBand: 2 }}
          onOpenChange={vi.fn()}
          onOptsChange={vi.fn()}
          onReadingModeChange={vi.fn()}
        />,
      );
    });

    const saveBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Save 5 clips for offline"),
    );
    expect(saveBtn).toBeTruthy();

    await act(async () => {
      saveBtn?.click();
    });
    for (let i = 0; i < 15; i += 1) {
      if (document.querySelector('[data-testid="offline-storage-readout"]')?.textContent?.includes("5 clips")) break;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }

    expect(document.querySelector('[role="alert"]')?.textContent).toBeUndefined();
    expect(document.querySelector('[data-testid="offline-storage-readout"]')?.textContent).toContain("5 clips");
    expect(document.body.textContent).toContain("Clear offline pack");

    // Verify zero signed tokens in Cache API
    const cache = cacheStorage.caches.get(OFFLINE_CACHE_NAME)!;
    for (const key of cache.store.keys()) {
      expect(isLogicalOfflineKey(key)).toBe(true);
      expect(key).not.toContain("secret-signed-12h-token");
    }

    // Switch to airplane mode and mount WatchView — must render clip-1 with Offline ready badge!
    offline = true;
    clearFridgeDataCache();
    clearPublished();

    await act(async () => {
      root.render(
        <WatchView
          active
          feedLibrary={library}
          level={null}
          focus={null}
          lane="cantonese"
          userId="u1"
          prefs={defaultUserPrefs}
          onOpenDisplay={vi.fn()}
          onOpenCourses={vi.fn()}
          onPrefsChange={vi.fn(async () => undefined)}
          onOpenClip={vi.fn()}
          onOpenCourseLesson={vi.fn()}
          onShadow={vi.fn()}
          onStateChanged={vi.fn(async () => undefined)}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.querySelector('[data-testid="offline-ready-badge"]')?.textContent).toContain("Offline ready");
    expect(container.querySelector('[data-current="true"]')?.getAttribute("data-clip")).toBe("clip-1");

    // Re-open DisplaySheet and clear the offline pack via 1-tap button
    await act(async () => {
      root.render(
        <DisplaySheet
          open
          surface="theater"
          lane="cantonese"
          opts={defaultUserPrefs.display_opts}
          readingMode={defaultUserPrefs.reading_mode}
          offline={{ feedLibrary: library, lane: "cantonese", kidsOnly: false, earBand: 2 }}
          onOpenChange={vi.fn()}
          onOptsChange={vi.fn()}
          onReadingModeChange={vi.fn()}
        />,
      );
    });
    const clearBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Clear offline pack"),
    );
    expect(clearBtn).toBeTruthy();
    await act(async () => clearBtn?.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.querySelector('[data-testid="offline-storage-readout"]')?.textContent).toContain("0 clips · 0 MB");

    await act(async () => root.unmount());
    container.remove();
  });

  test("formats byte sizes cleanly", async () => {
    expect(formatOfflineBytes(0)).toBe("0 MB");
    expect(formatOfflineBytes(14.2 * 1024 * 1024)).toBe("14.2 MB");
    expect(formatOfflineBytes(12_000)).toBe("12 KB");
    await expect(readOfflineJson({ label: "bad/label", path: "feed.json" }, env)).resolves.toBeNull();
  });
});
