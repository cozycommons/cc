import { Button } from "@ui-sdk/react/button";
import { BookOpen, Check, Mic, Play, SkipForward, Sparkles, Undo2 } from "lucide-react";
import type { CourseRef, LaneType } from "../../../src/contracts/watch.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import type { ClipFocus, ShadowRequest } from "../shell";
import { RubyText, RubyWord } from "../tone/RubyText";
import { syllablesOf } from "../words/syllables";
import { phrasesOf, type Phrase, type StopProgress } from "./stops";

export interface StopActions {
  lane: LaneType;
  prefs: UserPrefs;
  masteryOf: (id: string) => number;
  clipFor: (nodes: readonly string[]) => ClipFocus | null;
  courseFor: (nodes: readonly string[]) => CourseRef | null;
  onWatch: (clip: ClipFocus) => void;
  onSay: (request: ShadowRequest) => void;
  onGraph: (nodeId: string) => void;
  onCourse: (ref: CourseRef) => void;
  onMark: (progress: StopProgress, mark: "known" | "skipped" | null) => void;
}

const han = /\p{Script=Han}/u;

function PhraseText({ lane, prefs, phrase }: Pick<StopActions, "lane" | "prefs"> & { phrase: Phrase }) {
  const syllables = syllablesOf(lane, phrase.text, phrase.reading) ?? [];
  let next = 0;
  return (
    <RubyText opts={prefs.display_opts} readingMode={prefs.reading_mode}>
      {Array.from(phrase.text).map((char, index) => {
        const syllable = han.test(char) ? syllables[next++] : undefined;
        return <RubyWord key={index} lane={lane} word={{ id: String(index), text: char, syllables: syllable ? [syllable] : [] }} />;
      })}
    </RubyText>
  );
}

function sayRequest(lane: LaneType, phrase: Phrase, course: CourseRef | null): ShadowRequest {
  return {
    lane,
    text: phrase.text,
    english: phrase.english,
    syllables: (syllablesOf(lane, phrase.text, phrase.reading) ?? []).map((syllable) => ({ ...syllable, asrOk: true })),
    audio: null,
    f0: null,
    courseRefs: course ? [course] : undefined,
    nodeIds: phrase.nodes,
  };
}

export function StopDetails({ progress, ...actions }: StopActions & { progress: StopProgress }) {
  const { lane, prefs, masteryOf } = actions;
  const { stop, state, spoken } = progress;
  const { nodes } = stop[lane];
  const phrases = phrasesOf(stop, lane);
  const clip = actions.clipFor(nodes);
  const course = actions.courseFor(nodes);
  const say = (phrase: Phrase) => actions.onSay(sayRequest(lane, phrase, course));
  const next = phrases.find((phrase) => phrase.nodes.some((id) => masteryOf(id) < 2)) ?? phrases[0];
  const settled = state === "known" || state === "skipped";

  return (
    <div className="jn-details">
      <ul className="jn-phrases">
        {phrases.map((phrase) => (
          <li key={phrase.text}>
            <div>
              <PhraseText lane={lane} prefs={prefs} phrase={phrase} />
              <p>{phrase.english}</p>
            </div>
            {phrases.length > 1 && (
              <Button className="sf-icon-btn" aria-label={`Say ${phrase.text}`} onClick={() => say(phrase)}>
                <Mic size={18} aria-hidden="true" />
              </Button>
            )}
          </li>
        ))}
      </ul>

      <p className="jn-why">
        <strong>Why this next</strong> {stop.why}
      </p>

      <div className="jn-actions">
        <Button className="jn-action" data-primary="true" onClick={() => say(next)}>
          <Mic size={16} aria-hidden="true" /> Say it
        </Button>
        {clip && (
          <Button className="jn-action" onClick={() => actions.onWatch(clip)}>
            <Play size={16} aria-hidden="true" /> Watch clip
          </Button>
        )}
        <Button className="jn-action" onClick={() => actions.onGraph(nodes[0])}>
          <Sparkles size={16} aria-hidden="true" /> Graph
        </Button>
        {course && (
          <Button className="jn-action" title={course.title} onClick={() => actions.onCourse(course)}>
            <BookOpen size={16} aria-hidden="true" /> Course lesson
          </Button>
        )}
      </div>

      <div className="jn-foot">
        <span>{nodes.length > 1 ? `${spoken} of ${nodes.length} spoken` : spoken === 1 ? "Spoken" : "Say it once to finish"}</span>
        {settled ? (
          <Button className="jn-text" onClick={() => actions.onMark(progress, null)}>
            <Undo2 size={15} aria-hidden="true" /> {state === "known" ? "Practice it again" : "Bring it back"}
          </Button>
        ) : (
          state !== "done" && (
            <>
              <Button className="jn-text" onClick={() => actions.onMark(progress, "skipped")}>
                <SkipForward size={15} aria-hidden="true" /> Skip
              </Button>
              <Button className="jn-text" onClick={() => actions.onMark(progress, "known")}>
                <Check size={15} aria-hidden="true" /> I know this
              </Button>
            </>
          )
        )}
      </div>
    </div>
  );
}
