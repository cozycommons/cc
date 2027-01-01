import { TABLE_JOIN_PATH } from "../../src/contracts/limits.ts";

export const tabKeys = ["journey", "watch", "words", "library"] as const;
export type TabKey = (typeof tabKeys)[number];

export const librarySections = ["courses", "movies", "practice", "corpus"] as const;
export type LibrarySection = (typeof librarySections)[number];

export interface Place {
  tab: TabKey;
  section: LibrarySection;
}

const placeKey = "sprout:place";

function parsePlace(raw: string | null): Place | null {
  const [tab, section = "courses"] = (raw ?? "").split("/");
  const wanted = tab === "table" || tab === "home" ? "journey" : tab;
  const place = { tab: tabKeys.find((key) => key === wanted), section: librarySections.find((key) => key === section) };
  return place.tab && place.section ? { tab: place.tab, section: place.section } : null;
}

const joinKey = "sprout:join";
const hashJoin = "#/join/";

export function openedPlace(): { joinToken: string | null; tab: TabKey | null } {
  const { pathname, hash } = window.location;
  const invited = [
    [pathname, TABLE_JOIN_PATH],
    [hash, hashJoin],
  ].find(([place, prefix]) => place.startsWith(prefix));
  const [, name] = pathname.split("/");
  const tab = parsePlace(name)?.tab ?? null;
  if (invited || tab) window.history.replaceState(null, "", "/");
  try {
    if (invited) window.sessionStorage.setItem(joinKey, invited[0].slice(invited[1].length));
    const joinToken = window.sessionStorage.getItem(joinKey);
    return { joinToken, tab: joinToken === null ? tab : "journey" };
  } catch {
    return { joinToken: null, tab };
  }
}

export function forgetJoin(): void {
  window.sessionStorage.removeItem(joinKey);
}

export function savePlace({ tab, section }: Place, how: "push" | "replace" = "push"): void {
  const saved = `${tab}/${section}`;
  if (how === "replace") window.history.replaceState({ place: saved }, "");
  else if (window.history.state?.place !== saved) window.history.pushState({ place: saved }, "");
  try {
    window.sessionStorage.setItem(placeKey, saved);
  } catch {
    return;
  }
}

export function placeOf(state: unknown): Place | null {
  if (!state || typeof state !== "object" || !("place" in state)) return null;
  return typeof state.place === "string" ? parsePlace(state.place) : null;
}

export function loadPlace(): Place | null {
  try {
    return parsePlace(window.sessionStorage.getItem(placeKey));
  } catch {
    return null;
  }
}
