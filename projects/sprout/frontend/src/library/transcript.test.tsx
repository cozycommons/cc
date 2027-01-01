import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ScreeningLibrary } from "../components/ScreeningLibrary";
import { ScreeningPlayer } from "../components/ScreeningPlayer";
import { clearFridgeDataCache } from "../fridgeData";
import { learnerStorage } from "../learnerStorage";
import { clearScreening } from "../screening";
import { cueAt, lastSpokenLine, matchesLine, matchesQuery, normalizeSearch, parseSubtitles, parseTranscript, parseTranscriptPack, searchLine, type Transcript } from "./transcript";

const captions: Transcript = {
  source: "Study notes",
  cues: [
    { start: 0, end: 1.2, text: "早晨", reading: "zou2 san4", english: "Good morning" },
    { start: 4.5, end: 6, text: "唔該", reading: "m4 goi1", english: "Thanks" },
    { start: 6, end: 8, text: "再見", reading: "zoi3 gin3", english: "Goodbye" },
  ],
};

describe("subtitle import and search", () => {
  test("reads SRT, WebVTT with cue settings, tags, notes and adjacent cues", () => {
    const srt = parseSubtitles("\uFEFF1\r\n00:00:02,020 --> 00:00:05,123\r\n<i>Hello</i>\r\n世界\r\n\r\n2\r\n00:00:05,123 --> 00:00:07,001\r\n你好");
    expect(srt.cues.map((x) => x.text)).toEqual(["Hello 世界", "你好"]);
    expect(cueAt(srt.cues, 2.019)).toBe(-1);
    expect(cueAt(srt.cues, 2.02)).toBe(0);
    expect(cueAt(srt.cues, 5.123)).toBe(1);
    expect(cueAt(srt.cues, 7.001)).toBe(-1);
    const vtt = parseSubtitles("WEBVTT\n\nNOTE ignore me\n\nname\n00:01.200 --> 00:03.000 align:start\n<c.loud>Hi &amp; hello</c>");
    expect(vtt.cues).toEqual([{ start: 1.2, end: 3, text: "Hi & hello" }]);
    expect(parseSubtitles(JSON.stringify(captions)).cues).toEqual(captions.cues);
  });

  test("handles overlaps, gaps and bad times without attaching an empty track", () => {
    const sorted = parseTranscript({ cues: [{start: 1, end: 3, text: "two"}, {start: 0, end: 4, text: "one"}] });
    expect(cueAt(sorted.cues, 1.5)).toBe(1);
    expect(cueAt(sorted.cues, 3.3)).toBe(0);
    expect(cueAt(captions.cues, 3.2)).toBe(-1);
    expect(lastSpokenLine(captions.cues, 3.2)).toBe(0);
    expect(lastSpokenLine(captions.cues, -1)).toBe(-1);
    for (const value of ["", "WEBVTT", "{", "00:01.000 --> 00:00.001\nx", "00:65.12 --> 02:33.444\ny"]) {
      expect(() => parseSubtitles(value)).toThrow();
    }
    expect(() => parseTranscript({ cues: [{ text: "bad", start: NaN, end: 3 }] })).toThrow();
    expect(() => parseTranscript({ cues: [{ text: "", start: 0, end: 1 }] })).toThrow();
  });

  test("does not treat scattered or reversed syllables as a spoken phrase", () => {
    const body = {start: 1, end: 2, text: "埋，單", reading: "m4 goi1 maai4 daan1", english: "The check, please" };
    for (const query of ["埋單", "maai daan", "maai4 daan1", "check please"]) {
      expect(matchesLine(searchLine(body), query)).toBe(true);
    }
    for (const query of ["daan maai", "aai daan", "goi daan", "he check"]) {
      expect(matchesLine(searchLine(body), query)).toBe(false);
    }
  });

  test("limits a local transcript pack to existing titles and validates whole tracks", () => {
    const pack = { format: "sprout-transcripts-1", tracks: { study: captions, unrelated: { broken: true } } };
    const visible = new Set(["study"]);
    expect([...parseTranscriptPack(JSON.stringify(pack), visible).tracks.keys()]).toEqual(["study"]);
    expect(parseTranscriptPack(JSON.stringify(pack), new Set()).tracks.size).toBe(0);
    expect(() => parseTranscriptPack(JSON.stringify(pack), new Set(["unrelated"]))).toThrow();
    expect(() => parseTranscriptPack("{}", visible)).toThrow();
  });

  test("matches tones, plain romanization, characters, English and episode numbers", () => {
    const line = searchLine(captions.cues[0]);
    for (const q of ["zou2 san4", "zou san", "早晨", "good morning"]) {
      expect(matchesQuery(line, normalizeSearch(q).split(" "))).toBe(true);
    }
    expect(normalizeSearch("nǐ hǎo")).toBe("ni hao");
    expect(normalizeSearch("[S01.E002] Show")).toBe("s1e2 show");
    expect(matchesQuery("show s1e20", normalizeSearch("season 1 episode 2").split(" "))).toBe(false);
  });
});

describe("watch and read", () => {
  let el: HTMLDivElement;
  let root: Root;
  const find = (label: string) => {
    const btn = [...el.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label);
    if (!btn) throw new Error("Missing " + label);
    return btn;
  };
  const press = async (label: string) => { await act(async () => find(label).click()); };
  const change = async (element: HTMLInputElement, value: string) => {
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { set.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const video = () => el.querySelector("video")!;
  const tick = async (time: number) => { await act(async () => {
    video().currentTime = time;
    video().dispatchEvent(new Event("timeupdate"));
  }); };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    clearScreening();
    clearFridgeDataCache();
    localStorage.clear();
    learnerStorage.setLearner("reader");
    el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    el.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("jumps, repeats the chosen line, releases on manual seek, and saves only timestamps", async () => {
    await act(async () => root.render(<ScreeningPlayer id="demo_video_001" title="A visit" userId="reader"
      initialTrack={captions} src="https://files.example/ticket/movie.mp4" />));
    await tick(3.2);
    expect(el.querySelector(".tr-now")?.textContent).toContain("Good morning");
    expect(find("Replay line").disabled).toBe(false);
    await tick(4.6);
    expect(el.querySelector(".tr-now")?.textContent).toContain("m4 goi1");
    await press("Loop line");
    expect(video().currentTime).toBe(4.5);
    await tick(6.08);
    expect(video().currentTime).toBe(4.5);
    await tick(7.3);
    expect(video().currentTime).toBe(4.5);
    await act(async () => {
      video().currentTime = 7.3;
      video().dispatchEvent(new Event("seeking"));
    });
    await tick(7.3);
    expect(find("Loop line").getAttribute("aria-pressed")).toBe("false");
    await press("Save line");
    await press("Show saved lines");
    expect(el.querySelectorAll(".tr-line")).toHaveLength(1);
    expect(JSON.stringify(localStorage)).not.toMatch(/再見|Goodbye|files\.example|ticket/);
    await press("Follow video");
    await change(el.querySelector("input[type=search]")!, "zou san");
    expect(el.querySelectorAll(".tr-line")).toHaveLength(1);
    await act(async () => el.querySelector<HTMLButtonElement>(".tr-line")!.click());
    expect(video().currentTime).toBe(0);
    expect(video().play).toHaveBeenCalled();
    await press("Later 0.5s");
    await tick(0.1);
    expect(el.querySelector(".tr-now")?.textContent).toContain("First line");
  });

  test("keeps manual reading available, attaches a local copy at that cue and releases its URL", async () => {
    const create = vi.fn(() => "blob:private-copy");
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    await act(async () => root.render(<ScreeningPlayer id="demo_video_001" driveId="demo_video_001" title="Visit"
      userId="reader" initialTrack={captions} />));
    expect(el.querySelector("iframe, video")).toBeNull();
    await act(async () => el.querySelectorAll<HTMLButtonElement>(".tr-line")[1].click());
    expect(el.querySelector(".tr-now")?.textContent).toContain("Thanks");
    expect(el.querySelector('[aria-label="Replay line"]')).toBeNull();
    const input = el.querySelector<HTMLInputElement>('[aria-label="Choose local video"]')!;
    Object.defineProperty(input, "files", { value: [new File(["movie"], "episode.mp4")] });
    await act(async () => { input.dispatchEvent(new Event("change", {bubbles:true})); });
    expect(video().src).toBe("blob:private-copy");
    await act(async () => { video().dispatchEvent(new Event("loadedmetadata")); });
    expect(video().currentTime).toBe(4.5);
    await act(async () => root.render(null));
    expect(revoke).toHaveBeenCalledWith("blob:private-copy");
  });

  test("rejects a malformed replacement without discarding the last usable track", async () => {
    function Reader() {
      const [track, update] = useState<Transcript>();
      return <ScreeningPlayer id="demo_video_001" userId="reader" title="Visit" initialTrack={captions}
        imported={track} onImport={update} />;
    }
    await act(async () => root.render(<Reader />));
    const input = el.querySelector<HTMLInputElement>('[aria-label="Add subtitle file"]')!;
    async function load(text: string) {
      Object.defineProperty(input, "files", { configurable: true, value: [{name:"sample.srt", size:text.length, text:async()=>text}] });
      await act(async () => { input.dispatchEvent(new Event("change", { bubbles:true })); });
    }
    await load("1\n00:00:01,000 --> 00:00:03,000\nA local line");
    expect(el.textContent).toContain("A local line");
    await load("Oops");
    expect(el.querySelector("[role=alert]")?.textContent).toContain("No readable lines");
    expect(el.textContent).toContain("A local line");
    await press("Restore original");
    expect(el.textContent).toContain("Good morning");
  });

  test("repeats the final line instead of starting the next episode and honors explicit late seeks", async () => {
    const next = vi.fn();
    await act(async () => root.render(<ScreeningPlayer id="demo_video_003" userId="reader" title="Lunch"
      initialTime={9.5} src="https://files.example/movie.mp4" initialTrack={captions}
      nextUp={{ label: "Next episode", title: "Dinner", onPlay: next }} />));
    Object.defineProperty(video(), "duration", { configurable: true, value: 10 });
    await act(async () => { video().dispatchEvent(new Event("loadedmetadata")); });
    expect(video().currentTime).toBe(9.5);
    expect(el.querySelector(".tr-now")?.textContent).toContain("Goodbye");
    await press("Loop line");
    await act(async () => { video().dispatchEvent(new Event("ended")); });
    expect(video().currentTime).toBe(6);
    expect(el.querySelector(".cl-upnext")).toBeNull();
    expect(next).not.toHaveBeenCalled();
  });

  test("imports a library of searchable lines and reopens a saved line from the shelf", async () => {
    const base = "https://files.example/f/";
    vi.stubGlobal("fetch", async (req: RequestInfo | URL) => {
      const url = String(req);
      if (url.endsWith("/ticket")) return Response.json({base_url:base, expires_at:"2099-01-01T00:00:00Z"});
      if (url === base + "screening.json") return Response.json([
        {id:"demo_video_pack", title:"Family visit", group:"City", kind:"Movie"},
      ]);
      throw new Error("Unexpected request");
    });
    await act(async () => root.render(<ScreeningLibrary libraryId="pack" openId={null} userId="reader" />));
    const contents = JSON.stringify({ format: "sprout-transcripts-1", tracks: { demo_video_pack: captions }, glossary: { "唔該": ["m4 goi1", "please or thank you"] } });
    const input = el.querySelector<HTMLInputElement>('[aria-label="Choose transcript pack"]')!;
    Object.defineProperty(input, "files", { configurable:true, value:[{ name:"pack.json", size:contents.length, text:async()=>contents }] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles:true })); });
    expect(el.textContent).toContain("1 transcript added");
    await change(el.querySelector("input[type=search]")!, "m goi");
    expect(el.textContent).not.toContain("0 titles");
    const scroll = vi.fn(({ top }) => vi.stubGlobal("scrollY", top));
    vi.stubGlobal("scrollY", 1250);
    vi.stubGlobal("scrollTo", scroll);
    await act(async () => el.querySelector<HTMLButtonElement>(".sh-moment")!.click());
    expect(window.scrollY).toBe(0);
    expect(el.querySelector(".tr-now")?.textContent).toContain("Thanks");
    await press("m4 goi1");
    expect(el.querySelector(".tr-definition")?.textContent).toContain("please or thank you");
    await press("Close definition");
    const replacement = el.querySelector<HTMLInputElement>('[aria-label="Add subtitle file"]')!;
    const srt = "1\n00:00:04,500 --> 00:00:06,000\nUpdated text";
    Object.defineProperty(replacement, "files", { value: [{ name: "test.srt", size: srt.length, text: async () => srt }] });
    await act(async () => { replacement.dispatchEvent(new Event("change", { bubbles:true })); });
    expect(el.querySelector(".tr-now")?.textContent).toContain("Updated text");
    await press("Restore original");
    expect(el.querySelector(".tr-now")?.textContent).toContain("Thanks");
    await press("Save line");
    await press("All shows");
    expect(window.scrollY).toBe(1250);
    await change(el.querySelector("input[type=search]")!, "");
    await press("Saved lines");
    expect(el.querySelectorAll(".sh-moment")).toHaveLength(1);
    await act(async () => el.querySelector<HTMLButtonElement>(".sh-moment")!.click());
    expect(el.querySelector(".tr-now")?.textContent).toContain("Thanks");
    expect(JSON.stringify(localStorage)).not.toContain("Thanks");
  });

  test("discovers an episode beyond the first page, and fetches just its declared transcript", async () => {
    const base = "https://files.example/f/";
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (req: RequestInfo | URL) => {
      const url = String(req);
      calls.push(url);
      if (url.endsWith("/ticket")) return Response.json({base_url:base, expires_at:"2099-01-01T00:00:00Z"});
      if (url === base + "screening.json") return Response.json([
        { id: "demo_video_file", title: "On the pier", group: "City", kind: "Movie", file: "test.mp4", transcript: "../outside.json" },
        ...Array.from({length:63}, (_, i) => ({id:"episode_key_"+i, title:"S01E0"+i+"_Morning", group:"Tea House", kind:"TV", transcript:"lines-"+i+".json"})),
      ]);
      if (url === base + "lines-62.json") return Response.json(captions);
      throw new Error("Unexpected request");
    });
    await act(async () => root.render(<ScreeningLibrary libraryId="library" openId={null} userId="reader" />));
    expect(el.textContent).toContain("63 episodes");
    expect(calls.some(url => url.includes("lines-"))).toBe(false);
    await change(el.querySelector("input[type=search]")!, "tea house s1e62");
    const card = el.querySelector<HTMLButtonElement>(".rl-card")!;
    expect(card.textContent).toContain("Morning");
    await act(async () => card.click());
    expect(el.textContent).toContain("Good morning");
    expect(calls.filter(url => url.includes("lines-"))).toEqual([base + "lines-62.json"]);
    expect(el.querySelector("iframe,video")).toBeNull();
    await press("All shows");
    await change(el.querySelector("input[type=search]")!, "zou san");
    expect(el.textContent).toContain("In opened transcripts");
    const match = el.querySelector<HTMLButtonElement>(".sh-moment")!;
    await act(async () => match.click());
    expect(el.querySelector(".tr-now")?.textContent).toContain("Good morning");
    expect(calls.filter(url => url.includes("lines-"))).toHaveLength(1);
    expect(calls.some(url => url.includes("outside"))).toBe(false);
  });
});
