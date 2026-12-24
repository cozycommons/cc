import { TABLE_JOIN_PATH } from "../../src/contracts/limits.ts";

export const tabKeys = ["watch", "journey", "words", "library"] as const;
export type TabKey = (typeof tabKeys)[number];

export const librarySections = ["courses", "roadmap", "movies", "practice", "corpus"] as const;
export type LibrarySection = (typeof librarySections)[number];

export interface Place {
  tab: TabKey;
  section: LibrarySection;
}

const oldTabs: Record<string, string> = {
  review: "words",
  speak: "library/practice",
  tone: "library/practice",
  corpus: "library/corpus",
  roadmap: "library/roadmap",
  courses: "library/courses",
  library: "library/movies",
};

const storageKey = (userId: string) => `sprout:${userId}:tab:v2`;

function parsePlace(raw: string | null): Place | null {
  const [tab, section = "courses"] = (raw ?? "").split("/");
  const wanted = tab === "table" ? "journey" : tab;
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

export function savePlace(userId: string, { tab, section }: Place): void {
  try {
    window.localStorage.setItem(storageKey(userId), tab === "library" ? `${tab}/${section}` : tab);
  } catch {
    return;
  }
}

export function loadPlace(userId: string): Place | null {
  try {
    const saved = window.localStorage.getItem(storageKey(userId));
    if (saved !== null) return parsePlace(saved);
    const old = window.localStorage.getItem(`sprout:${userId}:tab`);
    const migrated = parsePlace(old === null ? null : (oldTabs[old] ?? null));
    if (migrated) savePlace(userId, migrated);
    return migrated;
  } catch {
    return null;
  }
}
