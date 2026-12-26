import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { AddUrlDialog } from "./AddUrlDialog";
import {
  buildBatchCommands,
  buildIngestCommand,
  enqueueClip,
  loadIngestQueue,
  MAX_QUEUE_ITEMS,
  parseVideoUrl,
  removeQueuedClip,
  saveIngestQueue,
  shellQuote,
} from "./addUrl";
import { WatchView } from "./WatchView";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(run: () => unknown): Promise<void> {
  await reactAct(async () => { await run(); });
  await reactAct(async () => { await vi.dynamicImportSettled(); });
}

describe("addUrl parsing and command generation", () => {
  test.each([
    [
      "https://www.tiktok.com/@hkfoodie/video/7345678901234567890?is_from_webapp=1&sender_device=pc",
      {
        url: "https://www.tiktok.com/@hkfoodie/video/7345678901234567890",
        platform: "tiktok",
        videoId: "7345678901234567890",
        suggestedCreator: "@hkfoodie",
      },
    ],
    [
      "https://vm.tiktok.com/ZM8abcDEF/",
      {
        url: "https://vm.tiktok.com/ZM8abcDEF/",
        platform: "tiktok",
        videoId: "ZM8abcDEF",
        suggestedCreator: "",
      },
    ],
    [
      "https://vt.tiktok.com/ZS9xyz123",
      {
        url: "https://vt.tiktok.com/ZS9xyz123/",
        platform: "tiktok",
        videoId: "ZS9xyz123",
        suggestedCreator: "",
      },
    ],
    [
      "https://www.tiktok.com/t/ZT89abcdE/",
      {
        url: "https://www.tiktok.com/t/ZT89abcdE/",
        platform: "tiktok",
        videoId: "ZT89abcdE",
        suggestedCreator: "",
      },
    ],
    [
      "https://m.tiktok.com/v/7345678901234567890.html",
      {
        url: "https://m.tiktok.com/v/7345678901234567890.html",
        platform: "tiktok",
        videoId: "7345678901234567890",
        suggestedCreator: "",
      },
    ],
    [
      "https://www.youtube.com/shorts/dQw4w9WgXcQ?feature=share",
      {
        url: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        platform: "youtube-shorts",
        videoId: "dQw4w9WgXcQ",
        suggestedCreator: "",
      },
    ],
    [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=tracking123",
      {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        platform: "youtube",
        videoId: "dQw4w9WgXcQ",
        suggestedCreator: "",
      },
    ],
    [
      "youtu.be/dQw4w9WgXcQ?t=12",
      {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        platform: "youtube",
        videoId: "dQw4w9WgXcQ",
        suggestedCreator: "",
      },
    ],
  ])("accepts valid link %s", (raw, expected) => {
    expect(parseVideoUrl(raw)).toEqual({ ok: true, value: expected });
  });

  test.each([
    "",
    "not a url",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://example.com/watch?v=dQw4w9WgXcQ",
    "https://www.tiktok.com/",
    "https://www.tiktok.com/@hkfoodie",
    "https://www.youtube.com/watch",
    "https://www.youtube.com/shorts/too-short",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ\nrm -rf /",
  ])("rejects unsupported or unsafe link %j", (raw) => {
    const result = parseVideoUrl(raw);
    expect(result.ok).toBe(false);
  });

  test("builds safely quoted ingest_url.py commands and batch scripts", () => {
    expect(
      buildIngestCommand({
        url: "https://www.tiktok.com/@hkfoodie/video/7345678901234567890",
        lane: "cantonese",
      }),
    ).toBe("python3 ingest_url.py 'https://www.tiktok.com/@hkfoodie/video/7345678901234567890' --lane cantonese");

    expect(
      buildIngestCommand({
        url: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        lane: "mandarin",
        creator: "Mama's Kitchen",
        kidSafe: true,
      }),
    ).toBe(
      "python3 ingest_url.py 'https://www.youtube.com/shorts/dQw4w9WgXcQ' --lane mandarin --creator 'Mama'\\''s Kitchen' --kid-safe",
    );

    expect(shellQuote("a'b\nc")).toBe("'a'\\''bc'");

    const queue = enqueueClip(
      enqueueClip([], {
        url: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        platform: "youtube-shorts",
        lane: "mandarin",
        creator: "",
        kidSafe: true,
      }),
      {
        url: "https://www.tiktok.com/@hkfoodie/video/7345678901234567890",
        platform: "tiktok",
        lane: "cantonese",
        creator: "@hkfoodie",
        kidSafe: false,
      },
    );
    expect(buildBatchCommands(queue).split("\n")).toHaveLength(2);
  });

  test("persists, deduplicates, removes, and caps the localStorage ingest queue", () => {
    window.localStorage.clear();
    let list = enqueueClip([], {
      url: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
      platform: "youtube-shorts",
      lane: "cantonese",
      creator: "First",
      kidSafe: false,
    });
    list = enqueueClip(list, {
      url: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
      platform: "youtube-shorts",
      lane: "mandarin",
      creator: "Updated",
      kidSafe: true,
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ lane: "mandarin", creator: "Updated", kidSafe: true });

    saveIngestQueue("user-1", list);
    expect(loadIngestQueue("user-1")).toEqual(list);
    expect(loadIngestQueue("user-2")).toEqual([]);

    const afterRemove = removeQueuedClip(list, list[0].id);
    expect(afterRemove).toEqual([]);

    window.localStorage.setItem("sprout:user-bad:ingest-queue", "{not json");
    expect(loadIngestQueue("user-bad")).toEqual([]);

    let many = list;
    for (let i = 0; i < MAX_QUEUE_ITEMS + 10; i += 1) {
      many = enqueueClip(many, {
        url: `https://www.youtube.com/shorts/vid${String(i).padStart(8, "0")}`,
        platform: "youtube-shorts",
        lane: "cantonese",
        creator: "",
        kidSafe: false,
      });
    }
    expect(many).toHaveLength(MAX_QUEUE_ITEMS);
  });
});

describe("AddUrlDialog UI", () => {
  let container: HTMLDivElement;
  let root: Root;
  let copied: string[];

  beforeEach(() => {
    window.localStorage.clear();
    copied = [];
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copied.push(text);
        }),
      },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const setInput = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  const findButton = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => (btn.getAttribute("aria-label") ?? btn.textContent?.trim()) === text || btn.textContent?.trim() === text,
    );

  test("validates URL, copies ingest_url.py command, and persists the To ingest queue across remounts", async () => {
    const render = () =>
      act(async () =>
        root.render(
          <AddUrlDialog
            open
            surface="theater"
            defaultLane="cantonese"
            defaultKidSafe={false}
            userId="u-matthew"
            onOpenChange={vi.fn()}
          />,
        ),
      );

    await render();

    const urlInput = document.querySelector<HTMLInputElement>('input[type="url"]')!;
    expect(urlInput).toBeTruthy();

    await setInput(urlInput, "https://example.com/nope");
    expect(document.body.textContent).toContain("Only TikTok and YouTube links are supported right now.");
    expect(document.querySelector('[data-testid="ingest-command"]')).toBeNull();

    await setInput(urlInput, "https://www.tiktok.com/@hkstreetfood/video/7345678901234567890?si=abc");
    const creatorInput = document.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(creatorInput.value).toBe("@hkstreetfood");

    const kidSwitch = document.querySelector<HTMLElement>('[role="switch"]')!;
    await act(async () => kidSwitch.click());

    const cmd = document.querySelector('[data-testid="ingest-command"]')?.textContent;
    expect(cmd).toBe(
      "python3 ingest_url.py 'https://www.tiktok.com/@hkstreetfood/video/7345678901234567890' --lane cantonese --creator '@hkstreetfood' --kid-safe",
    );

    await act(async () => findButton("Copy command")?.click());
    expect(copied.at(-1)).toBe(cmd);

    await act(async () => findButton("Add to queue")?.click());
    expect(document.body.textContent).toContain("To ingest (1)");
    expect(urlInput.value).toBe("");

    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(document.body.textContent).toContain("To ingest (1)");
    expect(document.body.textContent).toContain("@hkstreetfood");

    await act(async () => findButton("Copy all")?.click());
    expect(copied.at(-1)).toBe(cmd);

    const removeBtn = document.querySelector<HTMLButtonElement>('button[aria-label^="Remove "]');
    await act(async () => removeBtn?.click());
    expect(document.body.textContent).not.toContain("To ingest (1)");
  });

  test("WatchView opens the lazy AddUrlDialog from the + Add clip button even when no clips exist yet", async () => {
    await act(async () =>
      root.render(
        <WatchView
          active
          feedLibrary={null}
          level={null}
          focus={null}
          lane="mandarin"
          userId="u-matthew"
          prefs={defaultUserPrefs}
          onPrefsChange={vi.fn(async () => undefined)}
          onOpenClip={vi.fn()}
          onOpenCourseLesson={vi.fn()}
          onShadow={vi.fn()}
          onStateChanged={vi.fn(async () => undefined)}
          onOpenDisplay={vi.fn()}
          onOpenCourses={vi.fn()}
        />,
      ),
    );

    const addBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Add clip"),
    );
    expect(addBtn).toBeTruthy();
    await act(async () => addBtn?.click());
    expect(document.body.textContent).toContain("Add video URL");
  });
});
