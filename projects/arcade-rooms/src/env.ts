import type { CoopIndexDO, CoopRoomDO } from "./coop";
import type { ArcadeRoomHubDO } from "./hub";

export interface Env {
  ROOMS: DurableObjectNamespace<ArcadeRoomHubDO>;
  COOP: DurableObjectNamespace<CoopRoomDO>;
  COOP_INDEX: DurableObjectNamespace<CoopIndexDO>;
  REQUESTS?: RateLimit;
  /** The pages that may use co-op signaling. */
  ALLOWED_ORIGINS: string;
  /** The pages that may open a room socket. The API's own host is one: it serves the frame while there is no player origin. */
  ROOM_ORIGINS: string;
  COMMONS_CALLBACK_URL: string;
  ARCADE_ROOMS_SECRET?: string;
  CLOUDFLARE_TURN_TOKEN_ID?: string;
  CLOUDFLARE_TURN_API_TOKEN?: string;
}

/** The Worker checks who is asking and writes this header itself. An object is reachable only through it. */
export const CALLER = "X-Rooms-Caller";
