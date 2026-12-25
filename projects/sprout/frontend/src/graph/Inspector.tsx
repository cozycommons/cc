import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { BookOpen, Mic, Play, Star, X } from "lucide-react";
import { masteryNames, type GraphNode, type NodeMastery } from "../../../src/contracts/graph.ts";
import { hanOf, type CourseRef, type FeedManifest, type LaneType } from "../../../src/contracts/watch.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { CharacterBreakdown } from "../characters/CharacterBreakdown";
import type { ClipFocus, ShadowRequest } from "../shell";
import { Surface } from "../theme/Surface";
import { RubyText, RubyWord } from "../tone/RubyText";
import { kindLabels, masteryLabels } from "./Canvas";
import { bridges, coreNode, patternNotes } from "./core";
import { syllablesOf as spokenSyllables } from "../words/syllables";
import { courseRefsOf, FOCUS_LIMIT, neighbors, syllablesOf, uniqueCourses, type ViewGraph } from "./model";

export interface InspectorProps {
  id: string | null;
  view: ViewGraph;
  feed: FeedManifest | null;
  prefs: UserPrefs;
  mastery: NodeMastery;
  focused: boolean;
  focusCount: number;
  error: string | null;
  onClose: () => void;
  onSelect: (id: string) => void;
  onToggleFocus: (id: string) => void;
  onSetMastery: (id: string, mastery: NodeMastery) => void;
  onSay: (request: ShadowRequest) => void;
  onOpenClip: (focus: ClipFocus) => void;
  onOpenCourseLesson: (ref: CourseRef) => void;
}

function Headword({ node, prefs }: { node: GraphNode; prefs: UserPrefs }) {
  const syllables = "reading" in node ? syllablesOf(node.lane, node.label, node.reading) : null;
  if (!("reading" in node) || !syllables || node.label.includes("…")) {
    return (
      <p className="lg-headword">
        <span>{node.label}</span>
        {"reading" in node && prefs.reading_mode !== "hanzi" && <small>{node.reading}</small>}
      </p>
    );
  }
  return (
    <RubyText opts={{ ...prefs.display_opts, textStep: 3 }} readingMode={prefs.reading_mode}>
      <RubyWord lane={node.lane} word={{ id: node.id, text: node.label, syllables }} />
    </RubyText>
  );
}

function sayRequest(node: GraphNode, lessons: CourseRef[]): ShadowRequest | null {
  if (node.kind !== "word" && node.kind !== "pattern") return null;
  const example = patternNotes.get(node.id)?.example;
  const line = node.label.includes("…") && example
    ? example
    : { text: node.label, reading: node.reading, english: node.gloss };
  const syllables = spokenSyllables(node.lane, line.text, line.reading);
  if (!syllables) return null;
  return {
    lane: node.lane,
    text: line.text,
    english: line.english,
    syllables: syllables.map((syllable) => ({ ...syllable, asrOk: true })),
    audio: null,
    f0: null,
    courseRefs: lessons,
    nodeIds: [node.id],
  };
}

function clipsFor(node: GraphNode, view: ViewGraph, feed: FeedManifest | null) {
  const linked = node.kind === "clip" ? [node] : neighbors(view, node.id).filter((other) => other.kind === "clip");
  const clips = new Map(linked.map((clip) => [clip.clipId, { clipId: clip.clipId, title: clip.label, show: clip.gloss }]));
  const moments = node.kind === "pattern" ? (feed?.gluePacks.flatMap((pack) => pack.moments) ?? []) : [];
  return [...clips.values()].map((clip) => {
    const moment = moments.find((entry) => entry.patternId === node.id.slice("pattern:".length) && entry.clipId === clip.clipId);
    return { ...clip, lineId: moment?.lineId, note: moment?.note };
  });
}

function Links({ title, nodes, onSelect }: { title: string; nodes: GraphNode[]; onSelect: (id: string) => void }) {
  if (nodes.length === 0) return null;
  return (
    <section className="lg-section">
      <h3>{title}</h3>
      <ul className="lg-links">
        {nodes.map((node) => (
          <li key={node.id}>
            <Button className="lg-link" onClick={() => onSelect(node.id)}>
              <strong>{node.label}</strong>
              <span>{node.gloss}</span>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Details({ node, ...props }: InspectorProps & { node: GraphNode }) {
  const { view, feed, prefs, mastery, focused, focusCount, error, onClose, onSelect } = props;
  const linked = neighbors(view, node.id);
  const note = patternNotes.get(node.id);
  const pattern = node.kind === "pattern" ? feed?.patterns.find((entry) => entry.id === node.patternId) : undefined;
  const template = pattern?.template ?? note?.template;
  const bridge = coreNode(bridges.get(node.id) ?? "");
  const before = view.edges.flatMap((edge) => (edge.kind === "builds_on" && edge.from === node.id ? [view.nodes.get(edge.to)!] : []));
  const after = view.edges.flatMap((edge) => (edge.kind === "builds_on" && edge.to === node.id ? [view.nodes.get(edge.from)!] : []));
  const characters = linked.filter((other) => other.kind === "char");
  const related = linked.filter(
    (other) => (other.kind === "word" || other.kind === "pattern" || other.kind === "tone_pair") && !before.includes(other) && !after.includes(other),
  );
  const pair = node.kind === "tone_pair" ? linked.filter((other) => other.kind === "word") : [];
  const clips = clipsFor(node, view, feed);
  const lessons = uniqueCourses([
    ...(node.kind === "course_lesson" ? [node.course] : []),
    ...courseRefsOf(view, node.id),
    ...(pattern?.courseRefs ?? []),
  ]);
  const say = sayRequest(node, lessons);
  const full = !focused && focusCount >= FOCUS_LIMIT;
  const learnable = node.kind !== "clip" && node.kind !== "course_lesson";
  const viewLane: LaneType =
    "lane" in node
      ? node.lane
      : ([...view.nodes.values()].find((entry): entry is Extract<GraphNode, { lane: LaneType }> => "lane" in entry)?.lane ?? "cantonese");
  const showCharBreakdown =
    (node.kind === "word" || node.kind === "pattern" || node.kind === "char") && hanOf(node.label).length > 0;

  return (
    <>
      <div className="sf-sheet-head">
        <DialogTitle>{node.label}</DialogTitle>
        <DialogClose className="sf-icon-btn" aria-label="Close details">
          <X size={20} aria-hidden="true" />
        </DialogClose>
      </div>
      <DialogDescription className="lg-kind">
        {kindLabels[node.kind]}
        {node.gloss && <strong>{node.gloss}</strong>}
      </DialogDescription>
      {error && <p className="lg-alert" role="alert">{error}</p>}

      {pair.length > 0 ? (
        <div className="lg-pair">
          {pair.map((word) => (
            <Button key={word.id} className="lg-link" onClick={() => onSelect(word.id)}>
              <Headword node={word} prefs={{ ...prefs, display_opts: { ...prefs.display_opts, contours: true } }} />
              <span>{word.gloss}</span>
            </Button>
          ))}
        </div>
      ) : (
        learnable && <Headword node={node} prefs={prefs} />
      )}

      {learnable && (
        <>
          <div className="lg-actions">
            <Button className="sf-btn lg-focus" aria-pressed={focused} disabled={full} onClick={() => props.onToggleFocus(node.id)}>
              <Star size={18} aria-hidden="true" fill={focused ? "currentColor" : "none"} />
              {focused ? "In your focus" : "Set as focus"}
            </Button>
            {say && (
              <Button
                className="sf-btn lg-focus"
                onClick={() => {
                  onClose();
                  props.onSay(say);
                }}
              >
                Say it <Mic size={18} aria-hidden="true" />
              </Button>
            )}
          </div>
          {full && <p className="lg-hint">Focus holds up to {FOCUS_LIMIT} items. Remove one to add this.</p>}
          <SegmentedControl
            className="sf-seg lg-mastery"
            aria-label="How well you know this"
            value={String(mastery)}
            onValueChange={(value) => {
              const next = ([0, 1, 2, 3] as const).find((level) => String(level) === value);
              if (next !== undefined) props.onSetMastery(node.id, next);
            }}
          >
            {masteryNames.map((name, level) => (
              <SegmentedControlItem key={name} value={String(level)}>{masteryLabels[name]}</SegmentedControlItem>
            ))}
          </SegmentedControl>
        </>
      )}

      {(template || note) && (
        <section className="lg-section">
          <h3>How to use it</h3>
          {template && <p className="lg-template">{template}</p>}
          {note && (
            <>
              <p>{note.how}</p>
              <figure className="lg-example">
                <p lang={"lane" in node && node.lane === "mandarin" ? "zh-TW" : "zh-HK"}>{note.example.text}</p>
                {prefs.reading_mode !== "hanzi" && <p className="lg-example-reading">{note.example.reading}</p>}
                <figcaption>{note.example.english}</figcaption>
              </figure>
            </>
          )}
        </section>
      )}

      {bridge && "lane" in bridge && "reading" in bridge && (
        <section className="lg-section">
          <h3>In {bridge.lane === "mandarin" ? "Mandarin" : "Cantonese"}</h3>
          <p className="lg-bridge">
            <strong lang={bridge.lane === "mandarin" ? "zh-TW" : "zh-HK"}>{bridge.label}</strong>
            <span>{bridge.reading}</span>
          </p>
        </section>
      )}

      <Links title="Builds on" nodes={before} onSelect={onSelect} />
      <Links title="Leads to" nodes={after} onSelect={onSelect} />
      {showCharBreakdown && (
        <section className="lg-section">
          <h3>Character breakdown</h3>
          <CharacterBreakdown
            text={node.label}
            lane={viewLane}
            opts={prefs.display_opts}
            readingMode={prefs.reading_mode}
            syllables={"reading" in node ? (syllablesOf(viewLane, node.label, node.reading) ?? undefined) : undefined}
            graph={{ nodes: [...view.nodes.values()], edges: view.edges }}
            variant="paper"
            onSelectNode={onSelect}
          />
        </section>
      )}
      <Links title="Characters" nodes={characters} onSelect={onSelect} />
      {pair.length === 0 && node.kind !== "clip" && node.kind !== "course_lesson" && (
        <Links title={node.kind === "char" ? "Words with this character" : "Connected"} nodes={related} onSelect={onSelect} />
      )}

      {node.kind !== "course_lesson" && (
        <section className="lg-section">
          <h3>Show clips</h3>
          {clips.length === 0 ? (
            <p className="lg-hint">No clips use this yet.</p>
          ) : (
            <ul className="lg-links">
              {clips.map((clip) => (
                <li key={clip.clipId}>
                  <Button
                    className="lg-link"
                    onClick={() => {
                      onClose();
                      props.onOpenClip(clip.lineId ? { clipId: clip.clipId, lineId: clip.lineId } : { clipId: clip.clipId });
                    }}
                  >
                    <Play size={16} aria-hidden="true" />
                    <strong>{clip.title}</strong>
                    <span>{clip.note || clip.show}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {lessons.length > 0 && (
        <section className="lg-section">
          <h3>Original course</h3>
          <ul className="lg-links">
            {lessons.map((lesson) => (
              <li key={`${lesson.libraryLabel}/${lesson.lessonId}`}>
                <Button
                  className="lg-link"
                  onClick={() => {
                    onClose();
                    props.onOpenCourseLesson(lesson);
                  }}
                >
                  <BookOpen size={16} aria-hidden="true" />
                  <strong>Learn more in original course</strong>
                  <span>{lesson.title}</span>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function Inspector(props: InspectorProps) {
  const node = props.id === null ? undefined : props.view.nodes.get(props.id);
  return (
    <Dialog open={node !== undefined} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <DialogBackdrop className="sf-scrim" />
      <DialogContent className="sf-sheet">
        <Surface name="paper" className="sf-sheet-body lg-sheet">
          {node && <Details {...props} node={node} />}
        </Surface>
      </DialogContent>
    </Dialog>
  );
}
