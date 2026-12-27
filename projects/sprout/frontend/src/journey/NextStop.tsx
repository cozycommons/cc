import { Button } from "@ui-sdk/react/button";
import { BookOpen, ChevronRight, Play } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import { langTag, type StarterLanguage } from "../languages";
import type { ClipFocus } from "../shell";
import type { StopLinks } from "./stopLinks";
import { phrasesOf, type StopProgress } from "./stops";
import "./road.css";

interface NextStopProps {
  lane: StarterLanguage;
  progress: StopProgress;
  total: number;
  links: StopLinks;
  onOpen: () => void;
  onWatch: (clip: ClipFocus) => void;
  onCourse: (ref: CourseRef) => void;
}

export function NextStop({ lane, progress, total, links, onOpen, onWatch, onCourse }: NextStopProps) {
  const { stop, number, spoken } = progress;
  const [phrase] = phrasesOf(stop, lane);
  const lang = langTag(lane);
  return (
    <section className="jr-next" aria-labelledby="jr-next">
      <div>
        <p className="jr-eyebrow">Stop {number} of {total} · {stop.minutes} min</p>
        <h3 id="jr-next" className="jr-title">{stop.title}</h3>
        <p className="jr-dim">{stop.blurb}</p>
      </div>
      {phrase && (
        <p className="jr-say">
          <small>You will be able to say</small>
          <strong lang={lang}>{phrase.text}</strong>
          <span>{phrase.english}</span>
        </p>
      )}
      <Button className="jr-go" onClick={onOpen}>
        {spoken > 0 ? "Continue this stop" : "Open this stop"}
        <ChevronRight size={18} aria-hidden="true" />
      </Button>
      {(links.courses.length > 0 || links.clips.length > 0) && (
        <div className="jr-chips">
          {links.courses.slice(0, 2).map(({ ref, title }) => (
            <Button key={`${ref.libraryLabel}/${ref.lessonId}`} className="jr-chip" onClick={() => onCourse(ref)}>
              <BookOpen size={15} aria-hidden="true" />
              <span>{title}</span>
            </Button>
          ))}
          {links.clips.slice(0, 2).map(({ focus, title }) => (
            <Button key={focus.clipId} className="jr-chip" onClick={() => onWatch(focus)}>
              <Play size={15} aria-hidden="true" />
              <span>{title}</span>
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}
