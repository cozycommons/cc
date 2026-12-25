import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { decodeSpeechFrame, ToneCoachResult, type AsrScore } from "../../../src/contracts/speech.ts";
import type { ShadowRequest } from "../shell";
import { MicSession, type MicHandlers } from "./mic";
import { ShadowSheet } from "./ShadowSheet";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const FRAME = 320;
const TUNE_HZ = [186, 243, 173, 243];
const request: ShadowRequest = {
  lane: "cantonese",
  text: "你識唔識",
  english: "Do you know how?",
  syllables: [["你", "nei5", 5], ["識", "sik1", 1], ["唔", "m4", 4], ["識", "sik1", 1]].map(([char, reading, tone]) => ({
    char: String(char), reading: String(reading), tone: Number(tone), asrOk: true,
  })),
  audio: null,
  f0: null,
};

describe("ShadowSheet", () => {
  let root: Root;
  let container: HTMLDivElement;
  let handlers: MicHandlers;
  let clock: number;
  let session: { close: ReturnType<typeof vi.fn>; chime: ReturnType<typeof vi.fn> };
  let open: ReturnType<typeof vi.spyOn>;
  let coach: (turnId: string) => Response;
  let scored: number;
  let coachOnline: boolean;
  const onClose = vi.fn();
  const onResult = vi.fn();

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    clock = 0;
    scored = 0;
    coachOnline = true;
    let kept: Float32Array[] = [];
    session = { close: vi.fn(), chime: vi.fn() };
    open = vi.spyOn(MicSession, "open").mockImplementation(async (given) => {
      handlers = given;
      return {
        ...session,
        get now() { return clock; },
        play: async () => {},
        decode: async () => { throw new Error("no audio"); },
        stopPlaying: () => {},
        discard: () => { kept = []; },
        record: () => { kept = []; return []; },
        finish: () => {
          const pcm = new Float32Array(kept.length * FRAME);
          kept.forEach((part, i) => pcm.set(part, i * FRAME));
          return pcm;
        },
        keep: (part: Float32Array) => kept.push(part),
      } as unknown as MicSession;
    });
    const deliver = async (rms: number, frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        const hz = TUNE_HZ[Math.min(3, Math.floor(i / 10))];
        const pcm = Float32Array.from({ length: FRAME }, (_, s) => rms * 1.414 * Math.sin((2 * Math.PI * hz * (i * FRAME + s)) / 16_000));
        kept.push(pcm);
        clock += 0.02;
        handlers.onFrame({ time: clock, pcm, rms });
      }
    };
    speak = (ms) => act(async () => { await deliver(0.1, ms / 20); });
    silence = (ms) => act(async () => { await deliver(0.001, ms / 20); });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/speech/status")) return Response.json({ online: coachOnline });
      if (url.endsWith("/speech/score")) {
        scored += 1;
        return coach(decodeSpeechFrame(init?.body as Uint8Array).target.turnId);
      }
      return Response.json({ items: [] });
    }));
    coach = (turnId) => Response.json(answer(turnId, ["exact", "exact", "exact", "exact"]));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  let speak: (ms: number) => Promise<void>;
  let silence: (ms: number) => Promise<void>;

  function answer(turnId: string, matches: AsrScore["syllables"][number]["match"][]): AsrScore {
    return {
      turnId, heard: "你食唔識", latencyMs: 60,
      syllables: matches.map((match, index) => ({
        index, match, homophone: false, startMs: index * 200, endMs: index * 200 + 180,
        heardChar: match === "tone" ? "食" : request.syllables[index].char,
        heardReading: match === "tone" ? "sik6" : request.syllables[index].reading,
      })),
    };
  }

  const show = (shown: ShadowRequest | null = { ...request, onResult }) =>
    act(async () => root.render(
      <ShadowSheet request={shown} surface="paper" prefs={defaultUserPrefs} onPrefsChange={async () => {}} onOpenCourseLesson={() => {}} onClose={onClose} />,
    ));
  const phase = () => document.querySelector(".sh-stage")?.getAttribute("data-phase");
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const press = (name: string): Promise<void> => act(async () => {
    const button = [...document.querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name);
    expect(button, name).toBeTruthy();
    button?.click();
  });
  async function untilSpeak() {
    if (phase() === "prime") await press("Start speaking");
    await wait(0);
    expect(phase()).toBe("arm");
    await silence(300);
    await wait(300);
    expect(phase()).toBe("speak");
  }
  const sayLine = async () => {
    await speak(900);
    await silence(900);
    await wait(50);
  };

  test("listens, hears the line, passes and closes after 1.2 s", async () => {
    await show();
    await untilSpeak();
    expect(document.querySelector(".sh-vignette")?.getAttribute("data-on")).toBe("true");
    expect(document.querySelectorAll(".sh-wave")).toHaveLength(2);
    await sayLine();
    expect(phase()).toBe("pass");
    const [[result]] = onResult.mock.calls;
    expect(ToneCoachResult.parse(result)).toMatchObject({ mode: "full", total: 4 });
    expect(session.chime).toHaveBeenCalledOnce();
    await wait(1100);
    expect(onClose).not.toHaveBeenCalled();
    await wait(150);
    expect(onClose).toHaveBeenCalledOnce();
  });

  test("shows the alignment and reuses one microphone for the retry", async () => {
    coach = (turnId) => Response.json(answer(turnId, ["exact", "tone", "missed", "tone"]));
    await show();
    await untilSpeak();
    await sayLine();
    expect(phase()).toBe("retry");
    await act(async () => document.querySelector<HTMLElement>(".sh-mistakes-toggle")?.click());
    const table = document.querySelector(".sh-mistakes table");
    expect([...(table?.querySelectorAll("thead th") ?? [])].map((cell) => cell.textContent)).toEqual(["Hanzi", "You said", "Should be"]);
    expect(table?.textContent).toContain("識: you said tone 6, it's tone 1 (sik1)");
    expect(document.querySelector(".sh-line li[data-verdict] .sh-reading")?.closest("li")?.style.getPropertyValue("--tone")).toBe("");
    expect(document.querySelectorAll(".sh-plot-you").length).toBe(4);
    await wait(10_000);
    expect(phase()).toBe("retry");
    await press("Try again");
    await untilSpeak();
    expect(open).toHaveBeenCalledOnce();
  });

  test("says it checks the tune only when the coach is offline", async () => {
    coachOnline = false;
    await show();
    await wait(0);
    expect(document.body.textContent).toContain("Checking tune only");
    expect(document.body.textContent).toContain("Your recording stays on this device.");
    await untilSpeak();
    await sayLine();
    expect(scored).toBe(0);
    expect(onResult.mock.calls[0][0]).toMatchObject({ mode: "tune_only", red: 0 });
  });

  test("silence retries by itself without scoring", async () => {
    await show();
    await untilSpeak();
    await silence(8000);
    expect(phase()).toBe("retry");
    expect(scored).toBe(0);
    await wait(1500);
    expect(phase()).toBe("arm");
  });

  test("going quiet or closing releases the microphone", async () => {
    await show();
    await untilSpeak();
    await press("I can't speak right now");
    expect(phase()).toBe("quiet");
    expect(session.close).toHaveBeenCalled();
    session.close.mockClear();
    await press("I can speak now");
    await untilSpeak();
    await show(null);
    expect(session.close).toHaveBeenCalled();
  });

  test("an interruption asks for a tap and starts a new turn", async () => {
    await show();
    await untilSpeak();
    await act(async () => handlers.onInterrupted());
    expect(phase()).toBe("interrupted");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Tap to continue");
    await press("Start speaking");
    await untilSpeak();
  });

  test.each([
    ["is never heard", (turnId: string) => Response.json(answer(turnId, ["missed", "missed", "missed", "missed"])), 1500],
    ["scores badly", (turnId: string) => Response.json(answer(turnId, ["missed", "missed", "missed", "exact"])), 6000],
  ])("a microphone lost while a turn is checked asks for a tap when that turn %s", async (_, reply, retryMs) => {
    let respond = (_response: Response) => {};
    let turn = "";
    await show();
    await untilSpeak();
    const live = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!String(input).endsWith("/speech/score")) return live(input, init);
      turn = decodeSpeechFrame(init?.body as Uint8Array).target.turnId;
      return new Promise<Response>((resolve) => { respond = resolve; });
    });
    await speak(900);
    await silence(900);
    expect(phase()).toBe("checking");
    await act(async () => handlers.onInterrupted());
    expect(phase()).toBe("checking");
    await act(async () => respond(reply(turn)));
    await wait(0);
    expect(phase()).toBe("retry");
    await wait(retryMs);
    expect(phase()).toBe("interrupted");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Tap to continue");
    vi.mocked(fetch).mockImplementation(live);
    await press("Start speaking");
    await untilSpeak();
    expect(open).toHaveBeenCalledTimes(2);
  });

  test("a line too long to check never opens the microphone", async () => {
    await show();
    await untilSpeak();
    await show(null);
    open.mockClear();
    const syllables = Array.from({ length: 41 }, () => request.syllables[0]);
    await show({ ...request, syllables });
    await wait(0);
    expect(document.body.textContent).toContain("Listen to this line");
    expect(open).not.toHaveBeenCalled();
  });

  test("a new turn starts fresh when the microphone sends nothing before it", async () => {
    await show();
    await untilSpeak();
    await silence(8000);
    await wait(1500);
    expect(phase()).toBe("arm");
    await wait(300);
    expect(phase()).toBe("speak");
    await silence(100);
    expect(phase()).toBe("speak");
  });

  test("a blocked microphone explains what to do", async () => {
    open.mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    await show();
    await wait(0);
    if (!document.body.textContent?.includes("Allow the microphone")) await press("Start speaking");
    expect(phase()).toBe("prime");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Allow the microphone");
    expect(document.body.textContent).toContain("Your recording is checked, then deleted. It is never saved.");
  });

  test("recall hides the answer, never plays it, and tells the graph how it went", async () => {
    const onProgress = vi.fn();
    const nodeIds = ["pattern:kei4-sat6"];
    await show({ ...request, recall: true, nodeIds, onResult, onProgress });
    const line = () => document.querySelector(".sh-line")?.textContent;
    expect(line()).not.toContain("識");
    await untilSpeak();
    coach = (turnId) => Response.json(answer(turnId, ["missed", "missed", "missed", "exact"]));
    await sayLine();
    expect(phase()).toBe("retry");
    expect(line()).not.toContain("識");
    await press("Show the answer");
    expect(line()).toContain("識");
    coach = (turnId) => Response.json(answer(turnId, ["exact", "exact", "exact", "exact"]));
    await press("Try again");
    await untilSpeak();
    await sayLine();
    expect(phase()).toBe("pass");
    const events = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/graph/node-event"));
    expect(events.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { node_id: nodeIds[0], event: "exposed" },
      { node_id: nodeIds[0], event: "spoken" },
    ]);
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onResult.mock.calls.map(([, passed]) => passed)).toEqual([false, true]);
  });

  test("A/B replay plays actor then pauses 350 ms then plays learner voice and clears RAM on retry or close", async () => {
    const endedCallbacks: (() => void)[] = [];
    const createdBuffers: { data: Float32Array; getChannelData: () => Float32Array; numberOfChannels: number }[] = [];
    const closeContext = vi.fn(async () => {});
    vi.stubGlobal("AudioContext", class {
      state = "running";
      destination = {};
      resume = vi.fn(async () => {});
      close = closeContext;
      createBuffer(_ch: number, length: number) {
        const data = new Float32Array(length);
        const buf = { length, sampleRate: 16_000, numberOfChannels: 1, data, getChannelData: () => data };
        createdBuffers.push(buf);
        return buf;
      }
      decodeAudioData = vi.fn(async () => ({
        length: 4,
        sampleRate: 16_000,
        numberOfChannels: 1,
        getChannelData: () => new Float32Array([0.1, 0.2, 0.3, 0.4]),
      }));
      createBufferSource() {
        const src = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          start: vi.fn(() => { endedCallbacks.push(() => src.onended?.()); }),
          stop: vi.fn(),
        };
        return src;
      }
    });

    const baseFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/fridge/library")) {
        return Response.json({ items: [{ library_id: "lib-1", label: "sprout-watch-feed", published_at: "2026-12-20" }] });
      }
      if (url.endsWith("/ticket")) {
        return Response.json({ base_url: "https://files.example/t/", expires_at: "2099-01-01T00:00:00Z" });
      }
      if (url.includes("clips/demo/line.m4a")) {
        return new Response(new Uint8Array([1, 2, 3, 4]));
      }
      return baseFetch(input, init);
    });

    await show({
      ...request,
      audio: { ref: { label: "sprout-watch-feed", path: "clips/demo/line.m4a" }, leadMs: 0, durationMs: 800 },
      onResult,
    });
    await untilSpeak();
    await sayLine();
    expect(phase()).toBe("pass");

    const abButton = document.querySelector<HTMLButtonElement>(".sh-ab-primary");
    expect(abButton).toBeTruthy();
    expect(abButton?.textContent).toContain("Actor");
    expect(abButton?.textContent).toContain("Me");

    // Tapping Actor -> Me holds auto-close and plays Actor first.
    await act(async () => { abButton?.click(); });
    await wait(0);
    expect(document.querySelector(".sh-ab")?.getAttribute("data-ab-phase")).toBe("actor");
    expect(abButton?.textContent).toContain("Actor…");

    // Auto-close timer was held so the sheet stays open.
    await wait(2_000);
    expect(onClose).not.toHaveBeenCalled();

    // Actor finishes -> 350 ms gap -> learner voice plays.
    await act(async () => { endedCallbacks.shift()?.(); });
    await wait(0);
    expect(document.querySelector(".sh-ab")?.getAttribute("data-ab-phase")).toBe("gap");
    await wait(350);
    expect(document.querySelector(".sh-ab")?.getAttribute("data-ab-phase")).toBe("me");
    expect(abButton?.textContent).toContain("You…");
    expect(createdBuffers).toHaveLength(1);
    expect(createdBuffers[0].data.some((v) => v !== 0)).toBe(true);

    // Finish learner playback.
    await act(async () => { endedCallbacks.shift()?.(); });
    await wait(0);
    expect(document.querySelector(".sh-ab")?.getAttribute("data-ab-phase")).toBe("idle");

    // Starting the next turn immediately wipes the in-memory PCM AudioBuffer.
    await press("Say it again");
    expect(document.querySelector(".sh-ab")).toBeNull();
    expect(createdBuffers[0].data.every((v) => v === 0)).toBe(true);

    // Closing the sheet disposes the replay audio context cleanly.
    await show(null);
    expect(closeContext).toHaveBeenCalledOnce();
  });
});
