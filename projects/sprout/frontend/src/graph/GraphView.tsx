import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Star } from "lucide-react";
import { masteryNames, type GraphProgress, type NodeMastery } from "../../../src/contracts/graph.ts";
import type { FridgeLibraryItem } from "../api";
import { graphApi } from "../clients/graph";
import type { ShellProps } from "../shell";
import { Canvas, kindLabels, MasteryLegend, masteryLabels, nodeName } from "./Canvas";
import { usePublished } from "./feed";
import { buildFocusPlaylist, buildQuickFocusPlaylist, laneFocusIds } from "./focusPlaylist";
import { FocusPlaylistBar } from "./FocusPlaylistBar";
import { Inspector } from "./Inspector";
import { familiesOf, filterKeys, layoutGraph, type FilterKey } from "./layout";
import { FOCUS_LIMIT, recommend, spread, viewGraph, type Evidence } from "./model";
import "./graph.css";

export interface GraphViewProps extends ShellProps {
  feedLibrary: FridgeLibraryItem | null;
  target?: string | null;
}

const filterNames: Record<FilterKey, string> = {
  all: "All",
  glue: "Glue Patterns",
  tones: "Tone Pairs",
  chars: "Characters",
  focus: "My Focus",
};

const modes = [
  ["map", "Constellation"],
  ["list", "List"],
] as const;

const emptyNames: Record<FilterKey, string> = {
  all: "Nothing to show yet.",
  glue: "No glue patterns yet.",
  tones: "No tone pairs yet.",
  chars: "No shared characters yet.",
  focus: "Nothing in your focus yet. Open any item and set it as focus.",
};

interface Progress {
  rows: GraphProgress[];
  due: string[];
}

function useElementWidth() {
  const [width, setWidth] = useState(360);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((element: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!element) return;
    const measure = () => setWidth(element.clientWidth || 360);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(measure);
    observer.current.observe(element);
  }, []);
  return [width, ref] as const;
}

export function GraphView({ lane, prefs, onPrefsChange, onOpenClip, onOpenCourseLesson, onShadow, feedLibrary, target = null }: GraphViewProps) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const { published, retry } = usePublished(feedLibrary?.library_id ?? null);
  const { graph } = published;
  const [filter, setFilter] = useState<FilterKey>("all");
  const [mode, setMode] = useState<"map" | "list">("map");
  const [selected, setSelected] = useState<string | null>(null);
  const [width, widthRef] = useElementWidth();

  const refresh = useCallback(async () => {
    try {
      const snapshot = await graphApi.progress();
      const due = "due_node_ids" in snapshot && Array.isArray(snapshot.due_node_ids) ? snapshot.due_node_ids : [];
      setProgress({ rows: snapshot.nodes, due });
      setProgressError(null);
    } catch {
      setProgressError("Your progress could not be loaded.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const view = useMemo(() => viewGraph(graph, lane), [graph, lane]);
  const mastery = useMemo(
    () =>
      spread(
        graph,
        new Map<string, Evidence>((progress?.rows ?? []).map((row) => [row.node_id, row])),
      ),
    [graph, progress],
  );
  const masteryOf = useCallback((id: string): NodeMastery => mastery.get(id)?.mastery ?? 0, [mastery]);
  const focusIds = prefs.focus_node_ids;
  const kidsOnly = prefs.audience_preset === "kids";
  const activeFocusIds = useMemo(() => laneFocusIds(view, focusIds), [view, focusIds]);
  const focused = useMemo(() => new Set(focusIds.map((id) => view.twins.get(id) ?? id)), [focusIds, view]);
  const recommended = useMemo(
    () =>
      progress
        ? recommend(graph, { lane, mastery: masteryOf, focus: focusIds, due: new Set(progress.due) }).filter(
            (suggestion) => suggestion.reason !== "pinned",
          )
        : [],
    [graph, lane, masteryOf, focusIds, progress],
  );
  const suggestions = useMemo(() => recommended.slice(0, 3), [recommended]);
  const focusPlaylist = useMemo(
    () => buildFocusPlaylist({ view, feed: published.feed, nodeIds: activeFocusIds, source: "focus", kidsOnly }),
    [view, published.feed, activeFocusIds, kidsOnly],
  );
  const quickPlaylist = useMemo(
    () =>
      buildQuickFocusPlaylist({
        view,
        feed: published.feed,
        nodeIds: recommended.map((item) => item.nodeId),
        kidsOnly,
      }),
    [view, published.feed, recommended, kidsOnly],
  );
  const families = useMemo(() => familiesOf(view, filter, focusIds), [view, filter, focusIds]);
  const highlighted = target === null ? null : (view.twins.get(target) ?? target);
  const columns = Math.max(1, Math.min(4, Math.floor(width / 340)));
  const layout = useMemo(() => layoutGraph(view, families, columns), [view, families, columns]);
  const aliases = (id: string) => [id, ...[...view.twins].flatMap(([word, pattern]) => (pattern === id ? [word] : []))];

  function toggleFocus(id: string) {
    const ids = aliases(id);
    const rest = focusIds.filter((entry) => !ids.includes(entry));
    if (rest.length === focusIds.length && rest.length >= FOCUS_LIMIT) return;
    void onPrefsChange({ focus_node_ids: rest.length === focusIds.length ? [...focusIds, id] : rest });
  }

  async function setMastery(id: string, level: NodeMastery) {
    setSaveError(null);
    try {
      const saved = await Promise.all(aliases(id).map((entry) => graphApi.setMastery(entry, level)));
      if (saved.some((entry) => entry.mastery > level)) setSaveError("Your saved words and reviews keep this higher.");
    } catch {
      setSaveError("That could not be saved. Try again.");
    }
    await refresh();
  }

  function select(id: string | null) {
    setSaveError(null);
    setSelected(id);
  }

  const listed = [...layout.at.keys()].map((id) => view.nodes.get(id)!);

  return (
    <section className="lg" aria-labelledby="graph-heading" ref={widthRef}>
      <h1 id="graph-heading">Your learning graph</h1>

      {progressError && (
        <p className="lg-alert" role="alert">
          {progressError}
          <Button className="lg-retry" onClick={() => void refresh()}>Retry</Button>
        </p>
      )}
      {published.failed && (
        <p className="lg-alert" role="alert">
          Some show clips could not be loaded.
          <Button className="lg-retry" onClick={retry}>Retry</Button>
        </p>
      )}

      <FocusPlaylistBar
        lane={lane}
        focusCount={activeFocusIds.length}
        focusPlaylist={focusPlaylist}
        quickPlaylist={quickPlaylist}
        onOpenClip={onOpenClip}
        onSay={onShadow}
        onProgress={() => void refresh()}
      />

      {suggestions.length > 0 && (
        <section className="lg-next" aria-labelledby="graph-next">
          <h2 id="graph-next">Focus on next</h2>
          <ul>
            {suggestions.map((suggestion) => (
              <li key={suggestion.nodeId}>
                <Button className="lg-next-open" onClick={() => select(suggestion.nodeId)}>
                  <strong lang={lane === "cantonese" ? "zh-HK" : "zh-TW"}>{view.nodes.get(suggestion.nodeId)?.label}</strong>
                  <span>{suggestion.headline}</span>
                </Button>
                <Button
                  className="sf-icon-btn"
                  aria-label={`Set ${view.nodes.get(suggestion.nodeId)?.label} as focus`}
                  onClick={() => toggleFocus(suggestion.nodeId)}
                >
                  <Star size={18} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="lg-controls">
        <SegmentedControl
          className="lg-chips"
          aria-label="Show in graph"
          value={filter}
          onValueChange={(value) => {
            const next = filterKeys.find((key) => key === value);
            if (next) setFilter(next);
          }}
        >
          {filterKeys.map((key) => (
            <SegmentedControlItem key={key} value={key}>{filterNames[key]}</SegmentedControlItem>
          ))}
        </SegmentedControl>
        <SegmentedControl
          className="sf-seg lg-modes"
          aria-label="Layout"
          value={mode}
          onValueChange={(value) => {
            const next = modes.find(([key]) => key === value);
            if (next) setMode(next[0]);
          }}
        >
          {modes.map(([key, name]) => (
            <SegmentedControlItem key={key} value={key}>{name}</SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>

      {listed.length === 0 ? (
        <p className="lg-empty">{emptyNames[filter]}</p>
      ) : mode === "map" ? (
        <Canvas
          key={`${filter} ${lane} ${highlighted} ${width} ${layout.width}x${layout.height}`}
          view={view}
          layout={layout}
          width={width}
          masteryOf={masteryOf}
          focused={focused}
          selected={selected ?? highlighted}
          center={highlighted}
          readingMode={prefs.reading_mode}
          toneColors={prefs.display_opts.color === "tone"}
          onSelect={select}
        />
      ) : (
        <div className="lg-list">
          {Object.entries(kindLabels).map(([kind, name]) => {
            const nodes = listed.filter((node) => node.kind === kind);
            if (nodes.length === 0) return null;
            return (
              <section key={kind}>
                <h2>{name}s</h2>
                <ul>
                  {nodes.map((node) => (
                    <li key={node.id}>
                      <Button
                        className="lg-row"
                        data-node-id={node.id}
                        aria-label={nodeName(node, masteryOf(node.id), focused.has(node.id))}
                        onClick={() => select(node.id)}
                      >
                        <svg viewBox="-12 -12 24 24" aria-hidden="true">
                          {masteryOf(node.id) === 3 && <circle className="lg-halo" r="10.5" />}
                          <circle className="lg-disc" data-level={masteryOf(node.id)} r="7" />
                        </svg>
                        <span className="lg-row-word">
                          <strong>{node.label}</strong>
                          {"reading" in node && prefs.reading_mode !== "hanzi" && <small>{node.reading}</small>}
                        </span>
                        <span className="lg-row-gloss">{node.gloss}</span>
                        <span className="lg-row-state">
                          {focused.has(node.id) && <Star size={14} aria-hidden="true" fill="currentColor" />}
                          {masteryLabels[masteryNames[masteryOf(node.id)]]}
                        </span>
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}

      <MasteryLegend />

      <Inspector
        id={selected}
        view={view}
        feed={published.feed}
        prefs={prefs}
        mastery={selected === null ? 0 : masteryOf(selected)}
        focused={selected !== null && focused.has(selected)}
        focusCount={focusIds.length}
        error={saveError}
        onClose={() => select(null)}
        onSelect={select}
        onToggleFocus={toggleFocus}
        onSetMastery={(id, level) => void setMastery(id, level)}
        onSay={(request) => onShadow({ ...request, onProgress: () => void refresh() })}
        onOpenClip={onOpenClip}
        onOpenCourseLesson={onOpenCourseLesson}
      />
    </section>
  );
}
