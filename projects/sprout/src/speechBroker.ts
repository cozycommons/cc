import { DurableObject } from "cloudflare:workers";
import { agentIsLive, speechAgentPath } from "./routes/speech";
import { json } from "./storage";

export const SPEECH_TIMEOUT_MS = 6_000;
export const SPEECH_JOBS_PER_MINUTE = 20;
const MINUTE_MS = 60_000;
const REPLY_MAX_BYTES = 64_000;

interface Job {
  userId: string;
  socket: WebSocket;
  settle: (response: Response) => void;
}

const refuse = (detail: string, status: number, headers: Record<string, string> = {}) =>
  Response.json({ detail }, { status, headers: { "Cache-Control": "no-store", ...headers } });
const offline = () => refuse("coach_offline", 503);
const aborted = () => refuse("request_aborted", 499);

function readReply(message: string | ArrayBuffer): { turnId: string; failed: boolean; text: string } | null {
  const size = typeof message === "string" ? message.length : message.byteLength;
  if (size > REPLY_MAX_BYTES) return null;
  try {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    const reply: unknown = JSON.parse(text);
    if (!reply || typeof reply !== "object" || !("turnId" in reply) || typeof reply.turnId !== "string") return null;
    return { turnId: reply.turnId, failed: "error" in reply, text };
  } catch {
    return null;
  }
}

export class SpeechBrokerDO extends DurableObject {
  private readonly jobs = new Map<string, Job>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS speech_requests (user_id TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === speechAgentPath) return this.accept();
    if (pathname === "/status") return this.status();
    if (pathname === "/score" && request.method === "POST") return this.score(request);
    return json({ detail: "Not Found" }, 404);
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    const reply = readReply(message);
    if (!reply) return;
    const job = this.jobs.get(reply.turnId);
    if (!job || job.socket !== socket) return;
    job.settle(
      reply.failed
        ? refuse("coach_failed", 502)
        : new Response(reply.text, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    );
  }

  webSocketClose(socket: WebSocket): void {
    this.drop(socket);
  }

  webSocketError(socket: WebSocket): void {
    this.drop(socket);
  }

  private accept(): Response {
    for (const previous of this.ctx.getWebSockets()) {
      previous.close(1012, "Replaced by a newer agent");
      this.drop(previous);
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(Date.now());
    return new Response(null, { status: 101, webSocket: client });
  }

  private agent(): WebSocket | undefined {
    return this.ctx.getWebSockets().find((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(socket);
      return agentIsLive(socket.deserializeAttachment(), lastPing, Date.now());
    });
  }

  private status(): Response {
    const socket = this.agent();
    if (!socket) return json({ online: false });
    try {
      socket.send("wake");
    } catch {
      this.drop(socket);
      return json({ online: false });
    }
    return json({ online: true });
  }

  private drop(socket: WebSocket): void {
    for (const job of this.jobs.values()) {
      if (job.socket === socket) job.settle(offline());
    }
  }

  private async score(request: Request): Promise<Response> {
    const userId = request.headers.get("X-Sprout-User");
    const turnId = request.headers.get("X-Sprout-Turn");
    if (!userId || !turnId) return json({ detail: "Not Found" }, 404);
    const frame = await request.arrayBuffer();
    const { signal } = request;
    if (signal.aborted) return aborted();

    const socket = this.agent();
    if (!socket) return offline();
    if (this.jobs.has(turnId) || [...this.jobs.values()].some((job) => job.userId === userId)) {
      return refuse("coach_busy", 429, { "Retry-After": "1" });
    }
    const wait = this.takeSlot(userId);
    if (wait > 0) return refuse("rate_limited", 429, { "Retry-After": String(Math.ceil(wait / 1000)) });

    return new Promise<Response>((resolve) => {
      const settle = (response: Response) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.jobs.delete(turnId);
        resolve(response);
      };
      const cancel = () => settle(aborted());
      const timer = setTimeout(() => settle(refuse("coach_timeout", 504)), SPEECH_TIMEOUT_MS);
      signal.addEventListener("abort", cancel, { once: true });
      this.jobs.set(turnId, { userId, socket, settle });
      try {
        socket.send(frame);
      } catch {
        settle(offline());
      }
    });
  }

  private takeSlot(userId: string): number {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    sql.exec("DELETE FROM speech_requests WHERE at <= ?", now - MINUTE_MS);
    const recent = sql
      .exec<{ at: number }>("SELECT at FROM speech_requests WHERE user_id = ? ORDER BY at", userId)
      .toArray();
    if (recent.length >= SPEECH_JOBS_PER_MINUTE) return recent[0].at + MINUTE_MS - now;
    sql.exec("INSERT INTO speech_requests (user_id, at) VALUES (?, ?)", userId, now);
    return 0;
  }
}
