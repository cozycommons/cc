import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { defaultUserPrefs } from "../src/contracts/defaults";
import type { CurriculumManifest } from "../src/contracts/curriculum";
import { LearningGraph } from "../src/contracts/graph";
import { decodeSpeechFrame, encodeSpeechFrame, ToneCoachResult, type SpeechTarget } from "../src/contracts/speech";
import { CourseProgressInput } from "../src/schemas";
import { InviteToken, TableDetail } from "../src/contracts/table";
import { BitesManifest, FeedManifest, MediaRef, WatchClipV3 } from "../src/contracts/watch";
import { UserPrefs, UserPrefsPatch } from "../src/contracts/words";
import { contracts, jsonSchema, problems, type ContractName } from "../scripts/contracts";

const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const clip = (): WatchClipV3 => read("clip");
const feed = (): FeedManifest => read("feed");
const bites = (): BitesManifest => read("bites");
const graph = (): LearningGraph => read("graph");

const turnId = "10000000-0000-4000-8000-000000000001";

test.each(["clip", "feed", "bites", "graph", "curriculum"] as const)("the %s fixture is valid", (name) => {
  expect(problems(name, read(name))).toEqual([]);
});

test("fixtures agree with each other", () => {
  const clipIds = new Set([clip().id]);
  const patternIds = new Set(feed().patterns.map((pattern) => pattern.id));
  const biteIds = new Set(bites().bites.map((bite) => bite.id));
  for (const node of graph().nodes) {
    if (node.kind === "clip") expect(clipIds).toContain(node.clipId);
    if (node.kind === "pattern") expect(patternIds).toContain(node.patternId);
    if (node.kind === "tone_pair") expect(biteIds).toContain(node.biteId);
  }
  expect(feed().patterns.map((pattern) => pattern.label)).toEqual([
    "其實", "原來", "所以", "跟住", "好似", "雖然", "講真", "算啦",
  ]);
});

test("every contract exports a JSON Schema with patterns Python can compile", () => {
  for (const name of Object.keys(contracts) as ContractName[]) {
    const schema = JSON.stringify(jsonSchema(name));
    expect(schema).toContain('"additionalProperties":false');
    expect(schema).not.toMatch(/\\\\p\{|\\\\u\{/);
  }
});

test("a curriculum names every lesson, character and dialogue step it points at", () => {
  const value = read("curriculum") as CurriculumManifest;
  value.arcs[0].lessonIds = ["gone"];
  value.lessons[0].steps[0].ref = "gone";
  value.dialogues[0].nodes[0].choices[0].next = "gone";
  value.roleplays[0].learner = "gone";
  value.phrasePacks[0].phrases[1].id = value.phrasePacks[0].phrases[0].id;
  expect(problems("curriculum", value)).toEqual([
    "arcs.0.lessonIds.0: Unknown lesson gone", "lessons.0.steps.0.ref: Unknown phrases gone", "phrasePacks.0.phrases: Duplicate id",
    "dialogues.0.nodes.0.choices.0.next: Unknown node gone", "roleplays.0.learner: Unknown character gone",
  ]);
});

test("the longest curriculum and lesson ids fit the saved progress id", () => {
  const sized = (length: number) => {
    const value = read("curriculum") as CurriculumManifest;
    value.id = value.lessons[0].id = value.arcs[0].lessonIds[0] = "a".repeat(length);
    return problems("curriculum", value).map((problem) => problem.split(":")[0]);
  };
  expect(sized(64)).toEqual(["id", "lessons.0.id"]);
  expect(sized(63)).toEqual([]);
  const saves = (id: string) => CourseProgressInput.safeParse({ lesson_id: `${id}/${id}`, course_id: id, completed: true }).success;
  expect([saves("a".repeat(63)), saves("a".repeat(64))]).toEqual([true, false]);
});

describe("clip rules", () => {
  const broken: [string, (value: WatchClipV3) => void, string][] = [
    ["a ticketed URL", (c) => { c.video.path = "https://files.example/clip.mp4"; }, "video.path"],
    ["a missing dictionary entry", (c) => { c.lexicon = {}; }, "lexKey"],
    ["words that go back in time", (c) => { c.lines[0].words[1].startMs = 0; }, "words.1.startMs"],
    ["a tone that disagrees with the Jyutping", (c) => { c.lines[0].words[0].syllables[0].tone = 1; }, "reading"],
    ["a missing syllable", (c) => { c.lines[0].words[0].syllables.pop(); }, "syllables"],
    ["shadowing on a line the scorer cannot hear", (c) => { c.lines[0].shadow.baseline = 0.79; }, "shadow"],
    ["a pitch track longer than its line", (c) => { c.lines[0].f0?.st10.push(...Array(5).fill(0)); }, "f0"],
  ];
  test.each(broken)("rejects %s", (_name, change, path) => {
    const value = clip();
    change(value);
    expect(problems("clip", value).join("\n")).toContain(path);
  });
});

test("media references stay inside the library", () => {
  const ok = (path: string) => MediaRef.safeParse({ label: "sprout-watch-feed", path }).success;
  expect(ok("clips/a/line-l1.m4a")).toBe(true);
  for (const path of ["/a.m4a", "../a.m4a", "a/../b.m4a", "a//b.m4a", "a/", "a\\b", "a.m4a?ticket=1", ""]) {
    expect(ok(path), path).toBe(false);
  }
});

test("glue packs only use tagged clips from the feed", () => {
  const value = feed();
  value.clips[0].patternTags = ["jyun4-loi4", "syun3-laa1"];
  expect(problems("feed", value).join("\n")).toContain("Clip is not tagged with the pattern");
});

test("tone pairs use one speaker, the same sounds and different tones", () => {
  const tonePair = (value: BitesManifest) => {
    const bite = value.bites[0];
    if (bite.kind !== "tone_pair") throw new Error("Expected a tone pair first");
    return bite;
  };
  const twoVoices = bites();
  const audio = tonePair(twoVoices).phrases[1].audio;
  if (audio) audio.speakerId = "hk-voice-2";
  expect(problems("bites", twoVoices).join("\n")).toContain("needs audio from hk-voice-1");

  const silent = bites();
  tonePair(silent).phrases[0].audio = null;
  expect(problems("bites", silent)).toHaveLength(1);

  const sameTone = bites();
  Object.assign(tonePair(sameTone).phrases[1].syllables[0], { reading: "maai5", tone: 5 });
  expect(problems("bites", sameTone).join("\n")).toContain("must differ in tone");
});

test("graph edges join known nodes of the right kinds", () => {
  const unknown = graph();
  unknown.edges[0].to = "pattern:missing";
  expect(problems("graph", unknown).join("\n")).toContain("Unknown node");
  const backwards = graph();
  const [edge] = backwards.edges;
  [edge.from, edge.to] = [edge.to, edge.from];
  expect(problems("graph", backwards).join("\n")).toContain("cannot use a");
});

describe("tone coach result", () => {
  const syllable = (index: number, verdict: string, asrOk = true) => ({
    index, char: "買", reading: "maai5", verdict, heardReading: null, homophone: false, asrOk, note: "",
  });
  const result = {
    turnId, mode: "full", total: 4, green: 1, amber: 1, red: 1, unclear: 1, accuracy: 1 / 3,
    syllables: [syllable(0, "green"), syllable(1, "amber"), syllable(2, "red"), syllable(3, "unclear", false)],
  };
  const ok = (value: unknown) => ToneCoachResult.safeParse(value).success;

  test("accepts counts that add up", () => expect(ok(result)).toBe(true));
  test("rejects counts that do not add up", () => {
    expect(ok({ ...result, total: 5 })).toBe(false);
    expect(ok({ ...result, green: 2, amber: 0 })).toBe(false);
  });
  test("rejects red on a syllable the recognizer misses on the actor", () => {
    expect(ok({ ...result, syllables: [...result.syllables.slice(0, 2), syllable(2, "red", false), result.syllables[3]] })).toBe(false);
  });
  test("has no accuracy, not 0%, when nothing was scored", () => {
    const unclear = { ...result, total: 1, green: 0, amber: 0, red: 0, syllables: [syllable(0, "unclear")] };
    expect(ok({ ...unclear, accuracy: null })).toBe(true);
    expect(ok({ ...unclear, accuracy: 0 })).toBe(false);
  });
});

test("speech frames round-trip and reject bad input", () => {
  const target: SpeechTarget = {
    turnId, lane: "cantonese", text: "買", syllables: [{ char: "買", reading: "maai5", tone: 5, asrOk: true }],
    strictness: "normal", heritageTolerance: true, sampleRate: 16000,
  };
  const pcm = Int16Array.from([0, 1, -1, 32767, -32768]);
  const frame = encodeSpeechFrame(target, pcm);
  expect(decodeSpeechFrame(frame)).toEqual({ target, pcm });
  const offset = new Uint8Array(frame.length + 1);
  offset.set(frame, 1);
  expect(decodeSpeechFrame(offset.subarray(1)).pcm).toEqual(pcm);
  expect(() => decodeSpeechFrame(frame.subarray(0, frame.length - 1))).toThrow("Invalid speech frame");
  expect(() => encodeSpeechFrame(target, new Int16Array(200_000))).toThrow("too long");
});

test("a table seats six, once each", () => {
  const member = (seat: number) => ({
    userId: `10000000-0000-4000-8000-00000000000${seat}`, seat, displayName: `Seat ${seat}`, avatarId: "red-panda",
    joinedAt: "2026-12-23T00:00:00.000Z",
  });
  const table = {
    id: turnId, name: "Family", tz: "America/Los_Angeles", createdBy: member(1).userId, createdAt: "2026-12-23T00:00:00.000Z",
    day: "2026-12-23", members: [1, 2, 3, 4, 5, 6].map(member), bites: [{ slot: 1, biteId: "buy-or-sell-tones", title: "Buy or sell?" }], completions: [],
  };
  const ok = (value: unknown) => TableDetail.safeParse(value).success;
  expect(ok(table)).toBe(true);
  expect(ok({ ...table, members: [...table.members, member(7)] })).toBe(false);
  expect(ok({ ...table, members: [member(1), { ...member(2), seat: 1 }] })).toBe(false);
  expect(ok({ ...table, tz: "Mars/Olympus" })).toBe(false);
  expect(InviteToken.safeParse(`${turnId}.${"a".repeat(43)}`).success).toBe(true);
  expect(InviteToken.safeParse(`${turnId}.short`).success).toBe(false);
});

test("default preferences are valid and a patch may be partial", () => {
  expect(UserPrefs.parse(defaultUserPrefs)).toEqual(defaultUserPrefs);
  expect(UserPrefsPatch.parse({ display_opts: { textStep: 3 } })).toEqual({ display_opts: { textStep: 3 } });
  expect(UserPrefsPatch.safeParse({ voice_ref: { medianHz: 200, p10Hz: 210, p90Hz: 260 } }).success).toBe(false);
});
