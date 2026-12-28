import { Button } from "@ui-sdk/react/button";
import { BookOpen, Check, ChevronRight, Mic, Network, Play, SkipForward, Undo2 } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import type { StarterLanguage } from "../languages";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import type { ClipFocus, ShadowRequest } from "../shell";
import { RubyText, RubyWord } from "../tone/RubyText";
import { syllablesOf } from "../words/syllables";
import { formatTimestamp, type StopCourseLink, type StopLinks } from "./stopLinks";
import { phrasesOf, type Phrase, type Stop, type StopProgress } from "./stops";
import "./road.css";

export interface StopActions {
  lane: StarterLanguage;
  prefs: UserPrefs;
  masteryOf: (id: string) => number;
  linksFor: (stop: Stop) => StopLinks;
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

function sayRequest(lane: StarterLanguage, phrase: Phrase, courses: readonly StopCourseLink[]): ShadowRequest {
  const refs = courses.map((entry) => entry.ref);
  return {
    lane,
    text: phrase.text,
    english: phrase.english,
    syllables: (syllablesOf(lane, phrase.text, phrase.reading) ?? []).map((syllable) => ({ ...syllable, asrOk: true })),
    audio: null,
    f0: null,
    courseRefs: refs.length > 0 ? refs : undefined,
    nodeIds: phrase.nodes,
  };
}

export function StopDetails({ progress, ...actions }: StopActions & { progress: StopProgress }) {
  const { lane, prefs, masteryOf } = actions;
  const { stop, state, spoken, total } = progress;
  const { nodes } = stop[lane];
  const phrases = phrasesOf(stop, lane);
  const { clips, courses } = actions.linksFor(stop);
  const say = (phrase: Phrase) => actions.onSay(sayRequest(lane, phrase, courses));
  const next = phrases.find((phrase) => phrase.nodes.some((id) => masteryOf(id) < 2)) ?? phrases[0];
  const settled = state === "known" || state === "skipped";

  return (
    <div className="jn-details">
      <ul className="jn-phrases">
        {phrases.map((phrase) => {
          const phraseSpoken = phrase.nodes.length > 0 && phrase.nodes.every((id) => masteryOf(id) >= 2);
          return (
            <li key={phrase.text}>
              <div>
                <PhraseText lane={lane} prefs={prefs} phrase={phrase} />
                <p>{phrase.english}</p>
                {phraseSpoken && (
                  <span className="jr-phrase-done">
                    <Check size={13} strokeWidth={3} aria-hidden="true" /> Spoken
                  </span>
                )}
              </div>
              {phrases.length > 1 && (
                <Button className="sf-icon-btn" aria-label={`Say ${phrase.text}`} onClick={() => say(phrase)}>
                  <Mic size={18} aria-hidden="true" />
                </Button>
              )}
            </li>
          );
        })}
      </ul>

      <p className="jn-why">
        <strong>Why this next</strong> {stop.why}
      </p>

      <div className="jn-actions">
        <Button className="jn-action" data-primary="true" onClick={() => say(next)}>
          <Mic size={16} aria-hidden="true" /> Say it
        </Button>
        <Button className="jn-action" onClick={() => actions.onGraph(nodes[0])}>
          <Network size={16} aria-hidden="true" /> Graph
        </Button>
      </div>

      {(courses.length > 0 || clips.length > 0) && (
        <div className="jr-links">
          {courses.length > 0 && (
            <div className="jr-links-group">
              <p className="jr-links-label">
                {courses.length === 1 ? "Course lesson for this stop" : "Course lessons for this stop"}
              </p>
              <ul className="jr-links-list">
                {courses.map((course) => {
                  const meta = [
                    course.courseTitle,
                    course.ref.timestampSec !== undefined ? `Starts at ${formatTimestamp(course.ref.timestampSec)}` : undefined,
                    course.minutes ? `${course.minutes} min` : undefined,
                    course.done ? "Finished" : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <li key={`${course.ref.libraryLabel}/${course.ref.lessonId}`}>
                      <Button
                        className="jr-link-card"
                        data-done={course.done ? "true" : undefined}
                        aria-label={`Course lesson: ${course.title}`}
                        onClick={() => actions.onCourse(course.ref)}
                      >
                        <span className="jr-link-icon" aria-hidden="true">
                          {course.done ? <Check size={16} strokeWidth={3} /> : <BookOpen size={16} />}
                        </span>
                        <span className="jr-link-text">
                          <strong>{course.title}</strong>
                          {meta && <span>{meta}</span>}
                        </span>
                        <ChevronRight size={17} className="jr-link-arrow" aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {clips.length > 0 && (
            <div className="jr-links-group">
              <p className="jr-links-label">
                {clips.length === 1 ? "Clip using this" : "Clips using this"}
              </p>
              <ul className="jr-links-list">
                {clips.map((clip) => {
                  const meta = [
                    clip.showTitle,
                    clip.durationSec ? `${clip.durationSec}s` : undefined,
                    clip.note,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <li key={clip.focus.clipId}>
                      <Button
                        className="jr-link-card"
                        aria-label={`Watch clip: ${clip.title}`}
                        onClick={() => actions.onWatch(clip.focus)}
                      >
                        <span className="jr-link-icon" aria-hidden="true">
                          <Play size={15} fill="currentColor" />
                        </span>
                        <span className="jr-link-text">
                          <strong>{clip.title}</strong>
                          {meta && <span>{meta}</span>}
                        </span>
                        <ChevronRight size={17} className="jr-link-arrow" aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}

      <div className="jn-foot">
        <span>{total > 1 ? `${spoken} of ${total} spoken` : spoken === 1 ? "Spoken" : "Say it once to finish"}</span>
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
