import { describe, expect, test } from "vitest";
import type { Verdict } from "../../../src/contracts/speech.ts";
import {
  answerVisible,
  AUTO_RETRIES,
  captureFrom,
  longestTurnMs,
  loopReducer,
  newLoop,
  nextTimer,
  type LoopEvent,
  type LoopState,
  type Phase,
  type TurnOutcome,
} from "./machine";
import { newVad, stepVad, type VadResult } from "./vad";

const A = "10000000-0000-4000-8000-00000000000a";
const B = "10000000-0000-4000-8000-00000000000b";

function outcome(passed: boolean, turnId = A, verdict: Verdict = passed ? "green" : "red"): TurnOutcome {
  const counts = { green: 0, amber: 0, red: 0, unclear: 0, [verdict]: 1 };
  return {
    passed,
    result: { turnId, mode: "full", total: 1, ...counts, accuracy: verdict === "green" ? 1 : 0, syllables: [] },
    contour: { turnId, syllables: [] },
  };
}

const run = (events: LoopEvent[], from: LoopState = newLoop()) => events.reduce(loopReducer, from);
const toSpeak: LoopEvent[] = [
  { type: "ready", turnId: A },
  { type: "promptEnded", turnId: A },
  { type: "armed", turnId: A },
];
const toChecking: LoopEvent[] = [...toSpeak, { type: "spoke", turnId: A }];
const scored = (passed: boolean, verdict?: Verdict): LoopEvent => ({ type: "scored", turnId: A, outcome: outcome(passed, A, verdict) });

const reach: Record<Phase, LoopEvent[]> = {
  prime: [],
  listen: toSpeak.slice(0, 1),
  arm: toSpeak.slice(0, 2),
  speak: toSpeak,
  checking: toChecking,
  pass: [...toChecking, scored(true)],
  retry: [...toChecking, scored(false)],
  quiet: [{ type: "cannotSpeak" }],
  interrupted: [...toSpeak, { type: "interrupted" }],
  done: [...toChecking, scored(true), { type: "advance" }],
};
const phases = Object.keys(reach) as Phase[];

const events: Record<LoopEvent["type"], { event: LoopEvent; moves: Partial<Record<Phase, Phase>> }> = {
  ready: { event: { type: "ready", turnId: B }, moves: { prime: "listen", quiet: "listen", interrupted: "listen", retry: "listen", pass: "listen" } },
  blocked: { event: { type: "blocked" }, moves: { quiet: "prime", interrupted: "prime", retry: "prime", pass: "prime" } },
  promptEnded: { event: { type: "promptEnded", turnId: A }, moves: { listen: "arm" } },
  armed: { event: { type: "armed", turnId: A }, moves: { arm: "speak" } },
  spoke: { event: { type: "spoke", turnId: A }, moves: { speak: "checking" } },
  notHeard: { event: { type: "notHeard", turnId: A }, moves: { speak: "retry", checking: "retry" } },
  scored: { event: scored(true), moves: { checking: "pass" } },
  again: { event: { type: "again", turnId: B }, moves: { retry: "listen", pass: "listen" } },
  advance: { event: { type: "advance" }, moves: { pass: "done" } },
  hold: { event: { type: "hold" }, moves: {} },
  reveal: { event: { type: "reveal" }, moves: {} },
  cannotSpeak: {
    event: { type: "cannotSpeak" },
    moves: { prime: "quiet", listen: "quiet", arm: "quiet", speak: "quiet", checking: "quiet", pass: "quiet", retry: "quiet", interrupted: "quiet" },
  },
  interrupted: { event: { type: "interrupted" }, moves: { listen: "interrupted", arm: "interrupted", speak: "interrupted", retry: "interrupted" } },
};

describe("every event in every phase", () => {
  test.each(phases)("reaches %s", (phase) => expect(run(reach[phase]).phase).toBe(phase));

  for (const [type, { event, moves }] of Object.entries(events)) {
    test.each(phases)(`${type} from %s`, (phase) => {
      expect(loopReducer(run(reach[phase]), event).phase).toBe(moves[phase] ?? phase);
    });
  }
});

describe("turns", () => {
  test("drops a late result, prompt end or timer from an older turn", () => {
    const second = run([...toChecking, { type: "notHeard", turnId: A }, { type: "again", turnId: B }]);
    for (const type of ["promptEnded", "armed", "spoke", "notHeard"] as const) {
      expect(loopReducer(second, { type, turnId: A })).toBe(second);
    }
    const checkingB = run(["promptEnded", "armed", "spoke"].map((type) => ({ type, turnId: B }) as LoopEvent), second);
    expect(checkingB.phase).toBe("checking");
    expect(loopReducer(checkingB, scored(true))).toBe(checkingB);
    expect(loopReducer(checkingB, { type: "scored", turnId: B, outcome: outcome(true, A) })).toBe(checkingB);
    expect(loopReducer(checkingB, { type: "scored", turnId: B, outcome: outcome(true, B) }).phase).toBe("pass");
  });

  test("ignores a result that lands after the learner went quiet", () => {
    const quiet = run([...toChecking, { type: "cannotSpeak" }]);
    expect(loopReducer(quiet, scored(true))).toBe(quiet);
  });

  test("a new turn clears the last result", () => {
    expect(run([...reach.retry, { type: "again", turnId: B }])).toMatchObject({ outcome: null, held: false, turnId: B });
  });
});

describe("recall answers", () => {
  test("stay hidden through every retry", () => {
    let state = newLoop(true);
    for (const event of reach.retry) {
      state = loopReducer(state, event);
      expect(answerVisible(state)).toBe(false);
    }
    state = run([{ type: "again", turnId: A }, ...toSpeak.slice(1), { type: "notHeard", turnId: A }], state);
    expect(state.phase).toBe("retry");
    expect(answerVisible(state)).toBe(false);
  });

  test("show after a pass or when the learner asks", () => {
    expect(answerVisible(run(reach.pass, newLoop(true)))).toBe(true);
    expect(answerVisible(loopReducer(newLoop(true), { type: "reveal" }))).toBe(true);
    expect(answerVisible(newLoop())).toBe(true);
  });
});

describe("timers", () => {
  test("arms after 300 ms and leaves a clean pass after 1.2 s", () => {
    expect(nextTimer(run(reach.arm))).toEqual({ afterMs: 300, next: "armed" });
    expect(nextTimer(run(reach.pass))).toEqual({ afterMs: 1200, next: "advance" });
    for (const phase of ["prime", "listen", "speak", "checking", "quiet", "interrupted", "done"] as const) {
      expect(nextTimer(run(reach[phase]))).toBeNull();
    }
  });

  test("a pass with something to fix waits, and touching the card stops the clock", () => {
    expect(nextTimer(run([...toChecking, scored(true, "amber")]))).toBeNull();
    expect(nextTimer(run([...reach.pass, { type: "hold" }]))).toBeNull();
    expect(nextTimer(run([...reach.retry, { type: "hold" }]))).toBeNull();
  });

  test("retries on its own, then waits for the learner", () => {
    let state = newLoop();
    for (let miss = 1; miss <= AUTO_RETRIES; miss += 1) {
      state = run([{ type: miss === 1 ? "ready" : "again", turnId: A }, ...toSpeak.slice(1), { type: "notHeard", turnId: A }], state);
      expect(nextTimer(state)?.next).toBe(miss < AUTO_RETRIES ? "again" : undefined);
    }
  });

  test("keeps 400 ms of pre-roll but never the prompt", () => {
    expect(captureFrom(10, null)).toBeCloseTo(9.6);
    expect(captureFrom(10, 9.7)).toBeCloseTo(9.82);
    expect(captureFrom(10, 5)).toBeCloseTo(9.6);
    expect(longestTurnMs(1000)).toBe(6000);
    expect(longestTurnMs(9000)).toBe(11_500);
  });
});

describe("voice activity", () => {
  function listen(levels: number[], maxMs = 6000, vad = newVad([0.002, 0.003])): { result: VadResult; atMs: number } {
    let result: VadResult = "waiting";
    for (const [i, rms] of levels.entries()) {
      ({ vad, result } = stepVad(vad, rms, maxMs));
      if (result === "ended" || result === "not_heard") return { result, atMs: (i + 1) * 20 };
    }
    return { result, atMs: levels.length * 20 };
  }
  const ms = (duration: number, rms: number) => Array.from({ length: duration / 20 }, () => rms);

  test("ends 900 ms after the learner stops, and not in a shorter pause", () => {
    expect(listen([...ms(400, 0.002), ...ms(1000, 0.08), ...ms(2000, 0.002)])).toEqual({ result: "ended", atMs: 2300 });
    expect(listen([...ms(500, 0.08), ...ms(800, 0.002), ...ms(500, 0.08), ...ms(1000, 0.002)])).toEqual({ result: "ended", atMs: 2700 });
  });
  test("silence and clicks are not speech", () => {
    expect(listen(ms(7000, 0.002))).toEqual({ result: "not_heard", atMs: 6000 });
    expect(listen([...ms(40, 0.3), ...ms(6960, 0.002)]).result).toBe("not_heard");
  });
  test("a noisy room raises the bar", () => {
    const noisy = newVad(ms(300, 0.012));
    expect(listen(ms(7000, 0.02), 6000, noisy).result).toBe("not_heard");
    expect(listen([...ms(600, 0.1), ...ms(1200, 0.013)], 6000, noisy).result).toBe("ended");
  });
  test("speaking through Get ready does not deafen it", () => {
    expect(listen([...ms(600, 0.08), ...ms(1200, 0.003)], 6000, newVad(ms(300, 0.08))).result).toBe("ended");
  });
  test("stops at the limit while the learner is still talking", () => {
    expect(listen(ms(8000, 0.08))).toEqual({ result: "ended", atMs: 6000 });
  });
});
