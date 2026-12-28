import { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowRight, Check, Volume2 } from "lucide-react";
import type { AvatarId } from "../../../src/contracts/table.ts";
import { dayOf } from "../../../src/levels/days.ts";
import { levelName } from "../../../src/levels/start.ts";
import { Avatar } from "../Avatar";
import { langTag } from "../languages";
import { levelPicture, Picture as LevelPicture } from "../onboarding/pictures";
import { sayLine } from "../spokenLines";
import { Picture } from "./art/Picture";
import { storiesFor, storyKey } from "./catalog";
import { lessonOf } from "./lessons";
import type { Door, LessonRecord, StoryProgress } from "./progress";
import "./story.css";
import type { Line, ReplyAnswer, StoryCard, StoryLane } from "./types";

function Said({ line, lane }: { line: Line; lane: StoryLane }) {
  return (
    <Button className="st-said-line" aria-label={`Play ${line.text}, ${line.reading}`} onClick={() => void sayLine(line, lane)}>
      <Volume2 size={20} aria-hidden="true" />
      <span>
        <span className="st-han" lang={langTag(lane)}>{line.text}</span>
        <span className="st-reading">{line.reading}</span>
        <span className="st-english">{line.english}</span>
      </span>
    </Button>
  );
}

export interface StoryDoorProps {
  lane: StoryLane;
  door: Door | null;
  progress: StoryProgress;
  onSave: (key: string, patch: LessonRecord) => void;
  onPlay: (storyId: string) => void;
  /** What the learner says people did when they heard the line. */
  onReply: (storyId: string, answer: ReplyAnswer) => void;
}

/** The first thing on Home: yesterday's question, tonight's line, or the next story. */
export function StoryDoor({ lane, door, progress, onSave, onPlay, onReply }: StoryDoorProps) {
  const [answered, setAnswered] = useState<{ story: StoryCard; answer: ReplyAnswer } | null>(null);

  if (answered) {
    const { answer, story } = answered;
    return (
      <section className="st-door" data-kind="answered" aria-labelledby="st-door-title">
        <Picture id={answer.picture} />
        <div className="st-door-words">
          <h2 id="st-door-title">{answer.name}</h2>
          <p>{answer.note}</p>
          {answer.line && <Said line={answer.line} lane={lane} />}
          {answer.later && lessonOf(story.id).story(lane).tonight.lines.map((line) => <Said key={line.id} line={line} lane={lane} />)}
          <Button className="sf-btn" onClick={() => setAnswered(null)}>OK</Button>
        </div>
      </section>
    );
  }
  if (!door) return null;

  const { story } = door;
  if (door.kind === "play") {
    const first = Object.values(progress).every(({ done }) => done === undefined);
    return (
      <section className="st-door" data-kind="play" aria-labelledby="st-door-title">
        <Picture id={story.cover} />
        <div className="st-door-words">
          <p className="st-door-eyebrow">{first ? "Start here" : "Next story"} · {story.minutes} min</p>
          <h2 id="st-door-title">{story.title}</h2>
          <Button className="sf-btn" onClick={() => onPlay(story.id)}>
            Play
            <ArrowRight size={20} aria-hidden="true" />
          </Button>
        </div>
      </section>
    );
  }

  const { tonight, reply } = lessonOf(story.id).story(lane);
  if (door.kind === "reply") {
    const key = storyKey(story, lane);
    return (
      <section className="st-door" data-kind="reply" aria-labelledby="st-door-title">
        <div className="st-door-words">
          <h2 id="st-door-title">What did they say back?</h2>
          <p>
            You said{" "}
            <span className="st-han" lang={langTag(lane)}>{tonight.lines[0].text}</span>
          </p>
        </div>
        <div className="st-choices" data-count={reply.length}>
          {reply.map((answer) => (
            <Button
              key={answer.id}
              className="st-choice"
              aria-label={answer.name}
              onClick={() => {
                onSave(key, { reply: answer.id, replyOn: dayOf(new Date()), waits: (progress[key]?.waits ?? 0) + (answer.later ? 1 : 0) || undefined });
                onReply(story.id, answer);
                setAnswered({ story, answer });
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

  return (
    <section className="st-door" data-kind="tonight" aria-labelledby="st-door-title">
      <Picture id={tonight.picture} />
      <div className="st-door-words">
        <h2 id="st-door-title">Tonight</h2>
        {tonight.lines.map((line) => <Said key={line.id} line={line} lane={lane} />)}
        <p>{tonight.ask}</p>
        <Button className="st-text" onClick={() => onPlay((door.next ?? story).id)}>
          {door.next ? `Next story: ${door.next.title}` : "Play it again"}
        </Button>
      </div>
    </section>
  );
}

export interface StoryChapterProps {
  lane: StoryLane;
  kids: boolean;
  companion: AvatarId;
  progress: StoryProgress;
  /** The story that comes first, which is where the traveller stands. */
  next: StoryCard | null;
  onPlay: (storyId: string) => void;
}

/** The first chapter of the road: every story, under the name of what people do back. */
export function StoryChapter({ lane, kids, companion, progress, next, onPlay }: StoryChapterProps) {
  const mine = storiesFor(lane, kids);
  const levels = [...new Set(mine.map(({ level }) => level))];
  if (levels.length === 0) return null;
  return (
    <section className="st-chapter" aria-labelledby="st-chapter-title">
      <h3 id="st-chapter-title">Stories</h3>
      {levels.map((level) => (
        <div key={level} className="st-level-row">
          <p className="st-level">
            <span className="st-level-picture"><LevelPicture id={levelPicture(level)} /></span>
            {levelName(level)}
          </p>
          <ul>
            {mine.filter((story) => story.level === level).map((story) => {
              const done = progress[storyKey(story, lane)]?.done !== undefined;
              return (
                <li key={story.id}>
                  <Button
                    className="st-card"
                    data-next={story.id === next?.id || undefined}
                    aria-label={`${story.title}${done ? ", played" : ""}`}
                    onClick={() => onPlay(story.id)}
                  >
                    <Picture id={story.cover} />
                    <span className="st-card-title">{story.title}</span>
                    {done && <Check className="st-card-done" size={16} aria-hidden="true" />}
                    {story.id === next?.id && <span className="st-card-traveler"><Avatar id={companion} size={40} /></span>}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}
