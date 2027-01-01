import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { clearFridgeDataCache } from "../fridgeData";
import { starterBites } from "../table/openBites";
import { loadLineAudio } from "./lineAudio";

const ref = { label: "sprout-watch-feed", path: "clips/a/line-l1.m4a" };
const library = (library_id: string, published_at: string) => ({ library_id, label: ref.label, kind: "media", published_at });
let replies: Response[];
let calls: string[];

beforeEach(() => {
  clearFridgeDataCache();
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/fridge/library")) return Response.json({ items: [library("old", "2026-12-01"), library("new", "2026-12-20")] });
    if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
    return replies.shift() ?? new Response(null, { status: 404 });
  });
});

afterEach(() => vi.unstubAllGlobals());

test("reads from the newest library and renews an expired ticket", async () => {
  replies = [new Response(null, { status: 410 }), new Response("sound")];
  const audio = await loadLineAudio(ref, new AbortController().signal);
  expect(new TextDecoder().decode(audio ?? undefined)).toBe("sound");
  expect(calls.filter((url) => url.includes("/new/ticket"))).toHaveLength(2);
  expect(calls.at(-1)).toBe("https://files.example/t/clips/a/line-l1.m4a");
});

test("reads from the library it is told to, even when a newer one has the label", async () => {
  replies = [new Response("sound")];
  expect(await loadLineAudio(ref, new AbortController().signal, "old")).not.toBeNull();
  expect(calls.filter((url) => url.endsWith("/ticket"))).toEqual([expect.stringContaining("/old/")]);
});

test("gives up quietly when the clip or library is missing", async () => {
  replies = [];
  expect(await loadLineAudio(ref, new AbortController().signal)).toBeNull();
  expect(await loadLineAudio({ ...ref, label: "missing" }, new AbortController().signal)).toBeNull();
});

test("reads a starter phrase from the site, without asking Fridge", async () => {
  const [bite] = starterBites.cantonese[0];
  const starter = bite.kind === "clip" ? null : bite.phrases[0].audio;
  replies = [new Response("sound")];
  expect(await loadLineAudio(starter!.ref, new AbortController().signal)).not.toBeNull();
  expect(calls).toEqual(["/starter-audio/cantonese/no-sneaking-bites-p1.mp3"]);
});
