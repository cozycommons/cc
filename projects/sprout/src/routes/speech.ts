import { AsrScore, decodeSpeechFrame, SPEECH_FRAME_MAX_BYTES, type SpeechTarget } from "../contracts/speech.ts";
import { ApiError } from "../schemas";
import { json } from "../storage";
import type { RouteHandler } from "./context";

export const SPEECH_AGENT = "mini";
export const speechAgentPath = "/api/speech/agent";
export const STALE_PING_MS = 90_000;

export function agentIsLive(connectedAt: number, lastPing: Date | null, now: number): boolean {
  return now - (lastPing?.getTime() ?? connectedAt) < STALE_PING_MS;
}

async function readFrame(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new ApiError(413, "Recording is too long");
  if (Number(request.headers.get("Content-Length") ?? 0) > SPEECH_FRAME_MAX_BYTES) throw tooLarge();
  const frame = new Uint8Array(SPEECH_FRAME_MAX_BYTES);
  let length = 0;
  const reader = request.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    if (length + part.value.length > SPEECH_FRAME_MAX_BYTES) throw tooLarge();
    frame.set(part.value, length);
    length += part.value.length;
  }
  return frame.subarray(0, length);
}

function readTarget(frame: Uint8Array): SpeechTarget {
  const audioStart = frame.length < 4 ? 0 : 4 + new DataView(frame.buffer, frame.byteOffset).getUint32(0, true);
  const audioBytes = frame.length - audioStart;
  if (audioStart > 4 && audioBytes > 0 && audioBytes % 2 === 0) {
    try {
      return decodeSpeechFrame(frame.subarray(0, audioStart)).target;
    } catch {}
  }
  throw new ApiError(422, "Invalid speech frame");
}

function answers(score: AsrScore, target: SpeechTarget): boolean {
  const indexes = score.syllables.map((syllable) => syllable.index);
  return (
    score.turnId === target.turnId &&
    indexes.length === target.syllables.length &&
    new Set(indexes).size === indexes.length &&
    Math.max(...indexes) < target.syllables.length
  );
}

export const speechRoutes: RouteHandler = async ({ request, path, method, userId, services }) => {
  if (method === "GET" && path === "/api/sprout/speech/status") {
    if (!services.speech) return json({ online: false });
    return services.speech.getByName(SPEECH_AGENT).fetch(new Request("https://speech/status"));
  }
  if (method === "POST" && path === "/api/sprout/speech/score") {
    if (!services.speech) return json({ detail: "coach_offline" }, 503);
    if (!userId) throw new ApiError(401, "Authentication required");
    const frame = await readFrame(request);
    const target = readTarget(frame);
    const response = await services.speech.getByName(SPEECH_AGENT).fetch(
      new Request("https://speech/score", {
        method: "POST",
        headers: { "X-Sprout-User": userId, "X-Sprout-Turn": target.turnId },
        body: frame,
        signal: AbortSignal.any([request.signal]),
      }),
    );
    if (!response.ok) return response;
    const score = AsrScore.safeParse(await response.json());
    if (!score.success || !answers(score.data, target)) return json({ detail: "coach_failed" }, 502);
    return json(score.data);
  }
  return null;
};
