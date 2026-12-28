import { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowRight, Check, Volume2 } from "lucide-react";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { langTag } from "../languages";
import { playPhraseAudio } from "../speech";
import { Picture } from "./art/Picture";
import { lessonKey, lessonsFor, levels } from "./lessons";
import { dayOf, doorOf, useStoryProgress } from "./progress";
import { StoryPlayer } from "./StoryPlayer";
import "./story.css";
import type { Lesson, Line, ReplyAnswer, StoryLane } from "./types";

export interface StoryHomeProps {
  lane: StoryLane;
  userId: string | null;
  prefs: UserPrefs;
}

function useStories({ lane, userId, prefs }: StoryHomeProps) {
  const [progress, save] = useStoryProgress(userId);
  const [playing, setPlaying] = useState<Lesson | null>(null);
  const kids = prefs.audience_preset === "kids";
  const player = playing && (
    <StoryPlayer
      key={lessonKey(playing, lane)}
      lesson={playing}
      lane={lane}
      prefs={prefs}
      shelf={progress[lessonKey(playing, lane)]?.shelf ?? []}
      onShelf={(shelf) => save(lessonKey(playing, lane), { shelf })}
      onFinish={() => save(lessonKey(playing, lane), { done: dayOf(), reply: undefined, replyOn: undefined, waits: undefined })}
      onClose={() => setPlaying(null)}
    />
  );
  return { progress, save, kids, player, play: setPlaying };
}

function Said({ line, lane }: { line: Line; lane: StoryLane }) {
  return (
    <Button className="st-said-line" aria-label={`Play ${line.text}, ${line.reading}`} onClick={() => void playPhraseAudio(undefined, line.text, lane)}>
      <Volume2 size={20} aria-hidden="true" />
      <span>
        <span className="st-han" lang={langTag(lane)}>{line.text}</span>
        <span className="st-reading">{line.reading}</span>
        <span className="st-english">{line.english}</span>
      </span>
    </Button>
  );
}

/** The first thing on Home: yesterday's question, tonight's line, or the next story. */
export function StoryDoor(props: StoryHomeProps) {
  const { lane } = props;
  const { progress, save, kids, player, play } = useStories(props);
  const [answered, setAnswered] = useState<{ lesson: Lesson; answer: ReplyAnswer } | null>(null);
  const door = doorOf(lane, kids, progress, dayOf());

  if (answered) {
    const { answer } = answered;
    return (
      <section className="st-door" data-kind="answered" aria-labelledby="st-door-title">
        <Picture id={answer.picture} />
        <div className="st-door-words">
          <h2 id="st-door-title">{answer.name}</h2>
          <p>{answer.note}</p>
          {answer.line && <Said line={answer.line} lane={lane} />}
          {answer.later && answered.lesson.story(lane).tonight.lines.map((line) => <Said key={line.text} line={line} lane={lane} />)}
          <Button className="sf-btn" onClick={() => setAnswered(null)}>OK</Button>
        </div>
      </section>
    );
  }
  if (!door) return null;

  const { lesson } = door;
  const story = lesson.story(lane);
  if (door.kind === "reply") {
    const key = lessonKey(lesson, lane);
    return (
      <section className="st-door" data-kind="reply" aria-labelledby="st-door-title">
        <div className="st-door-words">
          <h2 id="st-door-title">What did they say back?</h2>
          <p>
            You said{" "}
            <span className="st-han" lang={langTag(lane)}>{story.tonight.lines[0].text}</span>
          </p>
        </div>
        <div className="st-choices" data-count={story.reply.length}>
          {story.reply.map((answer) => (
            <Button
              key={answer.id}
              className="st-choice"
              aria-label={answer.name}
              onClick={() => {
                save(key, { reply: answer.id, replyOn: dayOf(), waits: (progress[key]?.waits ?? 0) + (answer.later ? 1 : 0) });
                setAnswered({ lesson, answer });
              }}
            >
              <Picture id={answer.picture} />
              <span className="st-choice-name">{answer.name}</span>
            </Button>
          ))}
        </div>
      </section>
    );
  }

  if (door.kind === "tonight") {
    return (
      <section className="st-door" data-kind="tonight" aria-labelledby="st-door-title">
        <Picture id={story.tonight.picture} />
        <div className="st-door-words">
          <h2 id="st-door-title">Tonight</h2>
          {story.tonight.lines.map((line) => <Said key={line.text} line={line} lane={lane} />)}
          <p>{story.tonight.ask}</p>
          <Button className="st-text" onClick={() => play(door.next ?? lesson)}>
            {door.next ? `Next story: ${door.next.title}` : "Play it again"}
          </Button>
        </div>
        {player}
      </section>
    );
  }

  return (
    <section className="st-door" data-kind="play" aria-labelledby="st-door-title">
      <Picture id={lesson.cover} />
      <div className="st-door-words">
        <p className="st-door-eyebrow">A {lesson.minutes} minute story</p>
        <h2 id="st-door-title">{lesson.title}</h2>
        <p>{lesson.hook}</p>
        <Button className="sf-btn" onClick={() => play(lesson)}>
          Play the story
          <ArrowRight size={20} aria-hidden="true" />
        </Button>
      </div>
      {player}
    </section>
  );
}

/** The first chapter of the road: every story, under the name of what people do back. */
export function StoryChapter(props: StoryHomeProps) {
  const { lane } = props;
  const { progress, kids, player, play } = useStories(props);
  const mine = lessonsFor(lane, kids);
  const shown = ([1, 2] as const).filter((level) => mine.some((lesson) => lesson.level === level));
  if (shown.length === 0) return null;
  return (
    <section className="st-chapter" aria-labelledby="st-chapter-title">
      <h3 id="st-chapter-title">Stories</h3>
      {shown.map((level) => (
        <div key={level} className="st-level-row">
          <p className="st-level">
            <Picture id={levels[level].picture} />
            {levels[level].name}
          </p>
          <ul>
            {mine.filter((lesson) => lesson.level === level).map((lesson) => {
              const done = progress[lessonKey(lesson, lane)]?.done !== undefined;
              return (
                <li key={lesson.id}>
                  <Button className="st-card" aria-label={`${lesson.title}${done ? ", played" : ""}`} onClick={() => play(lesson)}>
                    <Picture id={lesson.cover} />
                    <span className="st-card-title">{lesson.title}</span>
                    {done && <Check className="st-card-done" size={16} aria-hidden="true" />}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {player}
    </section>
  );
}
