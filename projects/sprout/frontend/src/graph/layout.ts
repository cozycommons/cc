import type { GraphNode } from "../../../src/contracts/graph.ts";
import { neighbors, prerequisitesOf, type ViewGraph } from "./model.ts";

export const filterKeys = ["all", "glue", "tones", "chars", "focus"] as const;
export type FilterKey = (typeof filterKeys)[number];

export interface Family {
  hub: string;
  satellites: string[];
  outer: string[];
}

export interface Point {
  x: number;
  y: number;
}

export interface Layout {
  at: Map<string, Point>;
  width: number;
  height: number;
}

function depthOf(view: ViewGraph, id: string, seen: ReadonlySet<string> = new Set()): number {
  if (seen.has(id)) return 0;
  const path = new Set([...seen, id]);
  return Math.max(0, ...prerequisitesOf(view, id).map((before) => depthOf(view, before, path) + 1));
}

function collect(hubs: string[], members: GraphNode[], homeOf: (node: GraphNode) => string | undefined): Family[] {
  const families = new Map(hubs.map((hub): [string, Family] => [hub, { hub, satellites: [], outer: [] }]));
  for (const node of members) {
    if (families.has(node.id)) continue;
    const home = homeOf(node);
    const family = home === undefined ? undefined : families.get(home);
    if (family) family.satellites.push(node.id);
    else families.set(node.id, { hub: node.id, satellites: [], outer: [] });
  }
  return [...families.values()];
}

export function familiesOf(view: ViewGraph, filter: FilterKey, focus: readonly string[]): Family[] {
  const nodes = [...view.nodes.values()];
  const kindOf = (id: string) => view.nodes.get(id)?.kind;
  const ofKind = (...kinds: GraphNode["kind"][]) => nodes.filter((node) => kinds.includes(node.kind));
  const patterns = ofKind("pattern")
    .map((node) => node.id)
    .sort((a, b) => depthOf(view, a) - depthOf(view, b));
  const tonePairs = ofKind("tone_pair").map((node) => node.id);
  const linked = (id: string) => neighbors(view, id).map((node) => node.id);

  if (filter === "focus") {
    const hubs = [...new Set(focus.map((id) => view.twins.get(id) ?? id))].filter((id) => view.nodes.has(id));
    const taken = new Set(hubs);
    return hubs.map((hub) => {
      const satellites = linked(hub).filter((id) => !taken.has(id));
      for (const id of satellites) taken.add(id);
      return { hub, satellites, outer: [] };
    });
  }

  if (filter === "chars") {
    const hubs = ofKind("char")
      .map((node) => node.id)
      .sort((a, b) => linked(b).length - linked(a).length);
    const members = ofKind("word", "pattern").filter((node) => linked(node.id).some((id) => kindOf(id) === "char"));
    return collect(hubs, members, (node) => hubs.find((hub) => linked(hub).includes(node.id)));
  }

  if (filter === "tones") {
    const words = ofKind("word").filter((node) => linked(node.id).some((id) => kindOf(id) === "tone_pair"));
    return collect(tonePairs, words, (node) => tonePairs.find((hub) => linked(hub).includes(node.id)));
  }

  const hubs = filter === "glue" ? patterns : [...patterns, ...tonePairs];
  const home = new Map<string, string>(hubs.map((hub) => [hub, hub]));
  const charsOf = (id: string) => linked(id).filter((other) => kindOf(other) === "char");
  const words = ofKind("word");

  for (const word of words) {
    const direct =
      view.edges.find((edge) => edge.kind === "uses_pattern" && edge.from === word.id)?.to ??
      (filter === "all" ? tonePairs.find((hub) => linked(hub).includes(word.id)) : undefined);
    if (direct) home.set(word.id, direct);
  }
  for (const word of words) {
    if (home.has(word.id)) continue;
    const shared = charsOf(word.id);
    const sibling = [...home.keys()].find((id) => charsOf(id).some((char) => shared.includes(char)));
    if (sibling) home.set(word.id, home.get(sibling)!);
  }

  if (filter === "glue") {
    const members = words.filter((word) => view.edges.some((edge) => edge.kind === "uses_pattern" && edge.from === word.id));
    return collect(hubs, members, (node) => home.get(node.id));
  }

  const extras = ofKind("clip", "course_lesson");
  const families = collect(hubs, [...words, ...extras], (node) => {
    if (node.kind === "word") return home.get(node.id);
    const source = linked(node.id).find((id) => home.has(id));
    return source === undefined ? undefined : home.get(source);
  });

  const placed = new Set<string>();
  for (const family of families) {
    for (const id of [family.hub, ...family.satellites]) {
      for (const char of charsOf(id)) {
        if (placed.has(char) || linked(char).length < 2) continue;
        placed.add(char);
        family.outer.push(char);
      }
    }
  }
  return families;
}

const SLOT = 86;
const RING = 98;
const OUTER_GAP = 72;
const CHAR_SLOT = 52;

const polar = (center: Point, radius: number, angle: number): Point => ({
  x: center.x + radius * Math.cos(angle),
  y: center.y + radius * Math.sin(angle),
});

function ringOf(count: number): number {
  if (count === 0) return 0;
  return count === 1 ? RING : Math.max(RING, SLOT / (2 * Math.sin(Math.PI / count)));
}

function satelliteAngle(index: number, count: number): number {
  if (count === 1) return -Math.PI / 2;
  if (count === 2) return index === 0 ? Math.PI : 0;
  return -Math.PI / 2 + (2 * Math.PI * index) / count;
}

function radiusOf(family: Family): number {
  const ring = ringOf(family.satellites.length);
  if (family.outer.length > 0) return (ring || RING / 2) + OUTER_GAP + 36;
  return ring ? ring + 48 : 62;
}

function placeFamily(view: ViewGraph, family: Family, center: Point, at: Map<string, Point>): void {
  at.set(family.hub, center);
  const count = family.satellites.length;
  const ring = ringOf(count);
  const angles = new Map(family.satellites.map((id, index) => [id, satelliteAngle(index, count)]));
  for (const [id, angle] of angles) at.set(id, polar(center, ring, angle));

  const radius = (ring || RING / 2) + OUTER_GAP;
  const gap = Math.min((2 * Math.PI) / Math.max(1, family.outer.length), 2 * Math.asin(CHAR_SLOT / (2 * radius)));
  const wanted = family.outer
    .map((id) => {
      const sources = neighbors(view, id).flatMap((node) => angles.get(node.id) ?? []);
      const x = sources.reduce((sum, angle) => sum + Math.cos(angle), 0);
      const y = sources.reduce((sum, angle) => sum + Math.sin(angle), 0);
      return { id, angle: sources.length > 0 ? Math.atan2(y, x) : -Math.PI / 4 };
    })
    .sort((a, b) => a.angle - b.angle);
  let previous = -Infinity;
  for (const { id, angle } of wanted) {
    previous = Math.max(angle, previous + gap);
    at.set(id, polar(center, radius, previous));
  }
}

export function layoutGraph(view: ViewGraph, families: Family[], columns: number): Layout {
  const count = Math.max(1, Math.min(columns, families.length));
  const column = Math.max(0, ...families.map(radiusOf)) * 2;
  const heights = Array.from({ length: count }, (_, index) => (index % 2) * 48);
  const at = new Map<string, Point>();
  for (const family of families) {
    const shortest = heights.indexOf(Math.min(...heights));
    const radius = radiusOf(family);
    placeFamily(view, family, { x: column * (shortest + 0.5), y: heights[shortest] + radius }, at);
    heights[shortest] += radius * 2 + 12;
  }
  return { at, width: column * count, height: Math.max(0, ...heights) };
}
