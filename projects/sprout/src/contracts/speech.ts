import { z } from "zod";
import { ScoredLane, WatchSyllableV3 } from "./watch.ts";

export const Strictness = z.enum(["gentle", "normal", "strict"]);
export type Strictness = z.infer<typeof Strictness>;

export const TurnId = z.uuid().describe("New for every attempt. Drop any result whose turnId is not the current one.");

export const SpeechTarget = z.strictObject({
  turnId: TurnId,
  lane: ScoredLane,
  text: z.string().min(1).max(300),
  syllables: z
    .array(WatchSyllableV3.pick({ char: true, reading: true, tone: true, asrOk: true }))
    .min(1)
    .max(40),
  strictness: Strictness,
  heritageTolerance: z.boolean(),
  sampleRate: z.literal(16000),
});
export type SpeechTarget = z.infer<typeof SpeechTarget>;

const Index = z.int().nonnegative().describe("Position in SpeechTarget.syllables.");
const ms = z.int().nonnegative();

export const AsrScore = z.strictObject({
  turnId: TurnId,
  heard: z.string().max(300),
  syllables: z.array(
    z.strictObject({
      index: Index,
      match: z.enum(["exact", "tone", "sound", "missed"]).describe("tone: right sound, wrong tone. sound: wrong sound."),
      heardChar: z.string().max(4).nullable(),
      heardReading: z.string().max(12).nullable(),
      homophone: z.boolean().describe("A different character with the same sound. Accepted."),
      startMs: ms.nullable(),
      endMs: ms.nullable(),
    }),
  ),
  latencyMs: ms,
});
export type AsrScore = z.infer<typeof AsrScore>;

export const CONTOUR_POINTS = 16;

export const ContourScore = z.strictObject({
  turnId: TurnId,
  syllables: z.array(
    z.strictObject({
      index: Index,
      match: z.enum(["match", "off", "unclear"]),
      reference: z.enum(["canonical", "actor"]).nullable().describe("Whichever the learner was closer to."),
      heightSt: z.number().nullable().describe("Semitones above the reference."),
      slopeSt: z.number().nullable().describe("Rise minus the reference's rise, in semitones."),
      learnerSt: z.array(z.number().nullable()).length(CONTOUR_POINTS),
      referenceSt: z.array(z.number().nullable()).length(CONTOUR_POINTS),
    }),
  ),
});
export type ContourScore = z.infer<typeof ContourScore>;

export const Verdict = z.enum(["green", "amber", "red", "unclear"]);
export type Verdict = z.infer<typeof Verdict>;

export const SyllableVerdict = z
  .strictObject({
    index: Index,
    char: WatchSyllableV3.shape.char,
    reading: z.string().min(1).max(12),
    verdict: Verdict,
    heardReading: z.string().max(12).nullable(),
    homophone: z.boolean(),
    asrOk: z.boolean(),
    note: z.string().max(200),
  })
  .refine((syllable) => syllable.asrOk || syllable.verdict !== "red", {
    path: ["verdict"],
    message: "The recognizer misses this syllable on the actor, so it cannot be red",
  });
export type SyllableVerdict = z.infer<typeof SyllableVerdict>;

export const ToneCoachResult = z
  .strictObject({
    turnId: TurnId,
    mode: z.enum(["full", "tune_only"]).describe("tune_only when the recognizer is offline."),
    total: z.int().positive(),
    green: z.int().nonnegative(),
    amber: z.int().nonnegative(),
    red: z.int().nonnegative(),
    unclear: z.int().nonnegative(),
    accuracy: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe("green / (green + amber + red). Null when every syllable is unclear."),
    syllables: z.array(SyllableVerdict),
  })
  .superRefine((result, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (result.green + result.amber + result.red + result.unclear !== result.total) {
      fail("total", "green + amber + red + unclear must equal total");
    }
    if (result.syllables.length !== result.total) fail("syllables", "Needs one verdict per syllable");
    result.syllables.forEach((syllable, s) => {
      if (syllable.index !== s) fail("syllables", "Verdicts must be in order");
    });
    for (const verdict of Verdict.options) {
      if (result.syllables.filter((syllable) => syllable.verdict === verdict).length !== result[verdict]) {
        fail(verdict, "Count does not match the verdicts");
      }
    }
    const scored = result.green + result.amber + result.red;
    const expected = scored === 0 ? null : result.green / scored;
    if (expected === null ? result.accuracy !== null : result.accuracy === null || Math.abs(result.accuracy - expected) > 1e-6) {
      fail("accuracy", "Must be green / (green + amber + red), or null when nothing was scored");
    }
  });
export type ToneCoachResult = z.infer<typeof ToneCoachResult>;

export const SPEECH_FRAME_MAX_BYTES = 400_000;

export function encodeSpeechFrame(target: SpeechTarget, pcm: Int16Array): Uint8Array<ArrayBuffer> {
  const header = new TextEncoder().encode(JSON.stringify(SpeechTarget.parse(target)));
  const frame = new Uint8Array(4 + header.length + pcm.length * 2);
  if (frame.length > SPEECH_FRAME_MAX_BYTES) throw new Error("Recording is too long");
  const view = new DataView(frame.buffer);
  view.setUint32(0, header.length, true);
  frame.set(header, 4);
  for (let i = 0; i < pcm.length; i += 1) view.setInt16(4 + header.length + i * 2, pcm[i], true);
  return frame;
}

export function decodeSpeechFrame(frame: Uint8Array): { target: SpeechTarget; pcm: Int16Array } {
  if (frame.length < 4 || frame.length > SPEECH_FRAME_MAX_BYTES) throw new Error("Invalid speech frame");
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const headerLength = view.getUint32(0, true);
  const start = 4 + headerLength;
  if (headerLength === 0 || start > frame.length || (frame.length - start) % 2 !== 0) {
    throw new Error("Invalid speech frame");
  }
  const target = SpeechTarget.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4, start))),
  );
  const pcm = Int16Array.from({ length: (frame.length - start) / 2 }, (_, i) => view.getInt16(start + i * 2, true));
  return { target, pcm };
}
