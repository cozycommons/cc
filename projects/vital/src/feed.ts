export const FEED_URL = "https://display.safespace.io/value/live/a7796f34";
const MAX_BYTES = 64;
const TIMEOUT_MS = 4_000;
export const FEED_UNAVAILABLE_DETAIL = "The VITAL headcount is unavailable right now.";

export class FeedUnavailableError extends Error {
  constructor() {
    super(FEED_UNAVAILABLE_DETAIL);
    this.name = "FeedUnavailableError";
  }
}

export async function parseFeedResponse(response: Response): Promise<number> {
  const body = response.body;
  if (!response.ok || !body || body.locked || Number(response.headers.get("Content-Length")) > MAX_BYTES) {
    void body?.cancel().catch(() => undefined);
    throw new FeedUnavailableError();
  }

  const bytes = new Uint8Array(MAX_BYTES);
  const reader = body.getReader();
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > MAX_BYTES) throw new FeedUnavailableError();
      bytes.set(value, length);
      length += value.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)).trim();
    const people = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(people)) throw new FeedUnavailableError();
    return people;
  } catch {
    void reader.cancel().catch(() => undefined);
    throw new FeedUnavailableError();
  } finally {
    reader.releaseLock();
  }
}

export async function fetchLiveCount(fetchImpl = fetch): Promise<number> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new FeedUnavailableError());
    controller.abort();
  }, TIMEOUT_MS);
  try {
    return await Promise.race([
      // Cloudflare Workers rejects redirect: "error"; manual returns 3xx as !response.ok.
      fetchImpl(FEED_URL, { redirect: "manual", signal: controller.signal }).then(parseFeedResponse),
      deadline.promise,
    ]);
  } catch {
    throw new FeedUnavailableError();
  } finally {
    clearTimeout(timer);
  }
}

const NEW_YORK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "longOffset",
});
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function newYorkParts(date: Date) {
  return Object.fromEntries(NEW_YORK.formatToParts(date).map(({ type, value }) => [type, value]));
}

export function formatNewYorkTimestamp(date: Date): string {
  const { year, month, day, hour, minute, second, timeZoneName } = newYorkParts(date);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${timeZoneName.slice(3)}`;
}

export function getNewYorkSlot(date: Date) {
  const { weekday, hour } = newYorkParts(date);
  return { dayIndex: DAYS.indexOf(weekday), hour: Number(hour) };
}

export function typicalForDate(week: { hours: ReadonlyArray<ReadonlyArray<number | null>> }, date: Date): number | null {
  const { dayIndex, hour } = getNewYorkSlot(date);
  return week.hours[dayIndex]?.[hour] ?? null;
}
