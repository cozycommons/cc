import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import { Maximize, Minus, Plus } from "lucide-react";
import { masteryNames, type GraphNode, type NodeMastery } from "../../../src/contracts/graph.ts";
import type { ReadingMode } from "../../../src/contracts/words.ts";
import type { LanguageId } from "../languages";
import { toneColor } from "../tone/palette";
import type { Layout, Point } from "./layout";
import { neighbors, syllablesOf, type ViewGraph } from "./model";

export const masteryLabels: Record<(typeof masteryNames)[number], string> = {
  unseen: "Unseen",
  recognized: "Recognized",
  spoken: "Spoken",
  mastered: "Mastered",
};

export const kindLabels: Record<GraphNode["kind"], string> = {
  pattern: "Glue pattern",
  word: "Word",
  char: "Character",
  tone_pair: "Tone pair",
  clip: "Show clip",
  course_lesson: "Course lesson",
};

export function nodeName(node: GraphNode, mastery: NodeMastery, focused: boolean): string {
  return [
    node.label,
    "reading" in node ? node.reading : null,
    node.gloss,
    kindLabels[node.kind],
    masteryLabels[masteryNames[mastery]],
    focused ? "in focus" : null,
  ]
    .filter(Boolean)
    .join(", ");
}

const radii: Record<GraphNode["kind"], number> = { pattern: 34, tone_pair: 34, word: 27, char: 21, clip: 23, course_lesson: 23 };
const truncate = (text: string) => (Array.from(text).length > 14 ? `${Array.from(text).slice(0, 13).join("")}…` : text);
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

interface NodeProps {
  node: GraphNode;
  at: Point;
  mastery: NodeMastery;
  focused: boolean;
  selected: boolean;
  readingMode: ReadingMode;
  toneColors: boolean;
}

function NodeArt({ node, mastery, focused, selected, readingMode, toneColors }: Omit<NodeProps, "at">) {
  const radius = radii[node.kind];
  const reading = "reading" in node ? node.reading : null;
  const syllables = reading && "lane" in node ? syllablesOf(node.lane, node.label, reading) : null;
  const media = node.kind === "clip" || node.kind === "course_lesson";
  const hanzi = node.label.replace(" / ", "/");
  const size = [radius * 0.95, radius * 0.66, radius * 0.5, radius * 0.4][Math.min(3, Array.from(hanzi).length - 1)];
  const colored = (lane: LanguageId) =>
    syllables?.map((syllable, index) => (
      <tspan key={index} fill={toneColors ? toneColor(lane, syllable.tone) : undefined}>
        {index > 0 ? " " : ""}
        {syllable.reading}
      </tspan>
    )) ?? reading;

  return (
    <>
      {mastery === 3 && <circle className="lg-halo" r={radius + 5} />}
      {selected && <circle className="lg-selected" r={radius + 9} />}
      <circle className="lg-disc" data-kind={node.kind} data-level={mastery} r={radius} />
      {media ? (
        <path
          className="lg-glyph"
          d={node.kind === "clip" ? "M-6 -9 L10 0 L-6 9 Z" : "M-10 -7 Q-5 -10 0 -6 Q5 -10 10 -7 V8 Q5 5 0 9 Q-5 5 -10 8 Z"}
        />
      ) : readingMode === "reading" && reading && "lane" in node ? (
        <text className="lg-inner-reading" dy="0.35em">{colored(node.lane)}</text>
      ) : (
        <text className="lg-hanzi" dy="0.35em" style={{ fontSize: size }}>{hanzi}</text>
      )}
      {media ? (
        <text className="lg-caption" y={radius + 15}>{truncate(node.label)}</text>
      ) : (
        readingMode === "both" &&
        reading &&
        "lane" in node && <text className="lg-caption" y={radius + 15}>{colored(node.lane)}</text>
      )}
      {focused && (
        <g className="lg-star" transform={`translate(${radius * 0.75} ${-radius * 0.75})`}>
          <circle r="10" />
          <text dy="0.36em">★</text>
        </g>
      )}
    </>
  );
}

export function MasteryLegend() {
  return (
    <ul className="lg-legend" aria-label="Mastery rings">
      {masteryNames.map((name, level) => (
        <li key={name}>
          <svg viewBox="-12 -12 24 24" aria-hidden="true">
            {level === 3 && <circle className="lg-halo" r="10.5" />}
            <circle className="lg-disc" data-level={level} r="7" />
          </svg>
          {masteryLabels[name]}
        </li>
      ))}
    </ul>
  );
}

function edgePath(from: Point, to: Point, fromRadius: number, toRadius: number): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const start = { x: from.x + (dx / length) * fromRadius, y: from.y + (dy / length) * fromRadius };
  const end = { x: to.x - (dx / length) * (toRadius + 3), y: to.y - (dy / length) * (toRadius + 3) };
  const bend = 0.09;
  return `M${start.x} ${start.y} Q${(start.x + end.x) / 2 - dy * bend} ${(start.y + end.y) / 2 + dx * bend} ${end.x} ${end.y}`;
}

interface Transform {
  x: number;
  y: number;
  k: number;
}

export interface CanvasProps {
  view: ViewGraph;
  layout: Layout;
  width: number;
  masteryOf: (id: string) => NodeMastery;
  focused: ReadonlySet<string>;
  selected: string | null;
  center: string | null;
  readingMode: ReadingMode;
  toneColors: boolean;
  onSelect: (id: string) => void;
}

const FAMILY_REACH = 280;
const CONTROLS = 40;
const NODE_MARGIN = 52;

function initialTransform(view: ViewGraph, layout: Layout, width: number, center: string | null): Transform {
  const wide = clamp(width / (layout.width || width), 0.8, 1.1);
  if (center === null && layout.width * wide <= width) return { k: wide, x: (width - layout.width * wide) / 2, y: CONTROLS };
  const id = center !== null && layout.at.has(center) ? center : layout.at.keys().next().value;
  const hub = (id && layout.at.get(id)) || { x: 0, y: 0 };
  const family = id === undefined ? [] : neighbors(view, id).flatMap((node) => layout.at.get(node.id) ?? []);
  const near = family.map((point) => Math.hypot(point.x - hub.x, point.y - hub.y)).filter((reach) => reach < FAMILY_REACH);
  const reach = Math.max(NODE_MARGIN, ...near) + NODE_MARGIN;
  const k = clamp(width / 2 / reach, 0.7, 1.1);
  return { k, x: width / 2 - hub.x * k, y: Math.min(CONTROLS, reach * k + CONTROLS - hub.y * k) };
}

export function Canvas({ view, layout, width, masteryOf, focused, selected, center, readingMode, toneColors, onSelect }: CanvasProps) {
  const [transform, setTransform] = useState(() => initialTransform(view, layout, width, center));
  const svgRef = useRef<SVGSVGElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const start = useRef<Point>({ x: 0, y: 0 });
  const dragged = useRef(false);

  const height = () => svgRef.current?.clientHeight || 560;

  const zoom = (factor: number, middle: Point = { x: width / 2, y: height() / 2 }) =>
    setTransform(({ x, y, k }) => {
      const next = clamp(k * factor, 0.3, 2.5);
      return { k: next, x: middle.x - ((middle.x - x) * next) / k, y: middle.y - ((middle.y - y) * next) / k };
    });
  const pan = (dx: number, dy: number) => setTransform((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
  const fit = () => {
    const k = clamp(Math.min(width / layout.width, height() / layout.height), 0.2, 1.2);
    setTransform({ k, x: (width - layout.width * k) / 2, y: Math.max(0, (height() - layout.height * k) / 2) });
  };
  const reveal = (point: Point) =>
    setTransform((current) => {
      const x = current.x + point.x * current.k;
      const y = current.y + point.y * current.k;
      if (x > 40 && x < width - 40 && y > 40 && y < height() - 48) return current;
      return { k: current.k, x: width / 2 - point.x * current.k, y: height() / 2 - point.y * current.k };
    });

  const local = (event: { clientX: number; clientY: number }): Point => {
    const box = svgRef.current?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  };

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoom(Math.exp(-event.deltaY / 200), local(event));
    };
    svg.addEventListener("wheel", wheel, { passive: false });
    return () => svg.removeEventListener("wheel", wheel);
  });

  const down = (event: PointerEvent) => {
    if (pointers.current.size === 0) {
      dragged.current = false;
      start.current = local(event);
    }
    pointers.current.set(event.pointerId, local(event));
  };
  const move = (event: PointerEvent) => {
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const now = local(event);
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
    if (!dragged.current && !other && Math.hypot(now.x - start.current.x, now.y - start.current.y) < 6) return;
    dragged.current = true;
    svgRef.current?.setPointerCapture?.(event.pointerId);
    pointers.current.set(event.pointerId, now);
    if (!other) return pan(now.x - before.x, now.y - before.y);
    const spread = Math.hypot(before.x - other.x, before.y - other.y);
    if (spread > 0) {
      zoom(Math.hypot(now.x - other.x, now.y - other.y) / spread, { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 });
    }
  };
  const up = (event: PointerEvent) => void pointers.current.delete(event.pointerId);

  const keys = (event: KeyboardEvent) => {
    const step: Record<string, () => void> = {
      ArrowLeft: () => pan(60, 0),
      ArrowRight: () => pan(-60, 0),
      ArrowUp: () => pan(0, 60),
      ArrowDown: () => pan(0, -60),
      "+": () => zoom(1.2),
      "=": () => zoom(1.2),
      "-": () => zoom(1 / 1.2),
    };
    if (!step[event.key]) return;
    event.preventDefault();
    step[event.key]();
  };

  const ids = [...layout.at.keys()];

  return (
    <div className="lg-canvas">
      <svg
        ref={svgRef}
        role="group"
        aria-label="Learning constellation"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onPointerLeave={up}
        onKeyDown={keys}
      >
        <defs>
          <marker id="lg-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path className="lg-arrow" d="M0 0 L8 4 L0 8 Z" />
          </marker>
        </defs>
        <g transform={`translate(${transform.x} ${transform.y}) scale(${transform.k})`}>
          <g aria-hidden="true">
            {view.edges.map((edge) => {
              const forward = edge.kind === "builds_on";
              const sourceId = forward ? edge.to : edge.from;
              const targetId = forward ? edge.from : edge.to;
              const source = layout.at.get(sourceId);
              const target = layout.at.get(targetId);
              if (!source || !target) return null;
              return (
                <path
                  key={`${edge.kind} ${edge.from} ${edge.to}`}
                  className="lg-edge"
                  data-kind={edge.kind}
                  data-active={selected === edge.from || selected === edge.to}
                  data-long={Math.hypot(target.x - source.x, target.y - source.y) > 240}
                  d={edgePath(source, target, radii[view.nodes.get(sourceId)!.kind], radii[view.nodes.get(targetId)!.kind])}
                  markerEnd={forward ? "url(#lg-arrow)" : undefined}
                />
              );
            })}
          </g>
          {ids.map((id) => {
            const node = view.nodes.get(id)!;
            const at = layout.at.get(id)!;
            const mastery = masteryOf(id);
            return (
              <g
                key={id}
                className="lg-node"
                transform={`translate(${at.x} ${at.y})`}
                role="button"
                tabIndex={0}
                aria-label={nodeName(node, mastery, focused.has(id))}
                data-node-id={id}
                data-level={mastery}
                onClick={() => {
                  if (!dragged.current) onSelect(id);
                }}
                onFocus={(event) => {
                  if (event.currentTarget.matches(":focus-visible")) reveal(at);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onSelect(id);
                }}
              >
                <NodeArt
                  node={node}
                  mastery={mastery}
                  focused={focused.has(id)}
                  selected={selected === id}
                  readingMode={readingMode}
                  toneColors={toneColors}
                />
              </g>
            );
          })}
        </g>
      </svg>
      <div className="lg-zoom">
        <Button className="sf-icon-btn" aria-label="Zoom in" onClick={() => zoom(1.25)}>
          <Plus size={18} aria-hidden="true" />
        </Button>
        <Button className="sf-icon-btn" aria-label="Zoom out" onClick={() => zoom(0.8)}>
          <Minus size={18} aria-hidden="true" />
        </Button>
        <Button className="sf-icon-btn" aria-label="Fit the whole graph" onClick={fit}>
          <Maximize size={18} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
