import { useCallback, useEffect, useState } from "react";

export const VIEWS = ["inbox", "codes", "slos", "fridge"] as const;
export type View = (typeof VIEWS)[number];
export interface Route { view: View; id: string | null }

export function parseRoute(path: string): Route {
  const [first, second] = path.split("/").filter(Boolean);
  if (first === "issues") return { view: "inbox", id: /^PERF-\d{1,9}$/.test(second ?? "") ? second : null };
  if (first === "codes") return { view: "codes", id: second ? decodeURIComponent(second).slice(0, 32) : null };
  return { view: VIEWS.find((view) => view === first) ?? "inbox", id: null };
}
export const pathOf = ({ view, id }: Route) => (view === "inbox" ? (id ? `/issues/${id}` : "/") : `/${view}${id ? `/${encodeURIComponent(id)}` : ""}`);

export function useRoute() {
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  useEffect(() => {
    const back = () => setRoute(parseRoute(location.pathname));
    addEventListener("popstate", back);
    return () => removeEventListener("popstate", back);
  }, []);
  /** `replace` is for moving within a view, so that Back leaves it. */
  const go = useCallback((next: Route, replace = false) => {
    const path = pathOf(next);
    if (path !== location.pathname) history[replace ? "replaceState" : "pushState"](null, "", path);
    setRoute(next);
  }, []);
  return [route, go] as const;
}
export type Go = ReturnType<typeof useRoute>[1];
