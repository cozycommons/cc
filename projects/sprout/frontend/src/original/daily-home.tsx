import { useState } from "react";
import { resumePage, sessionPage, type CourseModel, type HomeStart } from "./courses";
import { nextRoot, shortCourse } from "./links";
import { Icon } from "./primitives";
import { ALL_CRITTERS, critterFor, SproutCritter } from "./sprout-critters";
import "./daily-home.css";

export interface HomeData {
  selected: CourseModel;
  models: CourseModel[];
  start: (HomeStart & { roundProgress?: { demo?: boolean; done: number; total: number } }) | undefined;
}
interface HomeProps {
  data: HomeData;
  choose: (courseId: string) => void;
}
function daySeed() {
  const now = new Date();
  return now.getFullYear() * 372 + now.getMonth() * 31 + now.getDate();
}

export function DailyHome({ data, choose }: HomeProps) {
  const activeIsCanto = /kickstarter/i.test(data.selected.course.title);
  const [lane, setLane] = useState<"cantonese" | "mandarin">(
    activeIsCanto ? "cantonese" : "mandarin",
  );
  const roadmap = nextRoot + "/roadmap/" + data.selected.course.id;
  const [critterOffset, setCritterOffset] = useState(0);
  const [cheerHero, setCheerHero] = useState(false);

  const seed = daySeed();
  const baseHero = critterFor("home", lane, seed);
  const heroIdx = (ALL_CRITTERS.indexOf(baseHero) + critterOffset) % ALL_CRITTERS.length;
  const heroCritter = ALL_CRITTERS[heroIdx] ?? "red-panda";
  const reviewHref = lane === "cantonese" ? nextRoot + "/review/cantonese" : nextRoot + "/review";
  const short = data.start?.roundProgress;
  const nextLesson = data.start
    ? {
        title: short?.demo ? "Hear the difference between B and P" : data.start.lesson.title,
        href: data.start.lesson.videos.length
          ? resumePage(data.selected) + (short ? "?round=1" : "")
          : data.start.href,
        minutes: data.start.minutes,
      }
    : null;
  function switchLane(nextLane: "cantonese" | "mandarin") {
    setLane(nextLane);

    const match = data.models.find((entry) =>
      nextLane === "cantonese"
        ? /kickstarter/i.test(entry.course.title)
        : /foundation/i.test(entry.course.title),
    );
    if (match && match.course.id !== data.selected.course.id) {
      choose(match.course.id);
    }
  }

  const model = data.selected;
  const path = model.stops.flatMap((stop) =>
    stop.lessons.filter((l) => l.available).map((lesson) => ({ lesson, stop })),
  );
  const at = path.findIndex(({ lesson }) => lesson === model.next);
  const later = [...path.slice(at + 1), ...path.slice(0, Math.max(0, at))]
    .filter(({ lesson }) => !model.done.get(lesson.id))
    .slice(0, 2);
  const previous =
    path
      .slice(0, at < 0 ? path.length : at)
      .reverse()
      .find(({ lesson }) => model.done.get(lesson.id)) ??
    path.find(({ lesson }) => model.done.get(lesson.id));
  function step({ lesson, stop }: (typeof path)[number], finished = false) {
    return (
      <a
        key={lesson.id}
        className="trail-stop"
        data-finished={finished}
        href={
          lesson.videos.length
            ? nextRoot + "/lesson/" + lesson.id
            : sessionPage(model, stop.index, lesson)
        }
      >
        <b>
          <Icon name={finished ? "check" : "book"} />
        </b>
        <span>
          <small>{finished ? "Finished" : "Coming up · Stop " + (stop.index + 1)}</small>
          {lesson.title}
        </span>
        <Icon name="arrow" />
      </a>
    );
  }

  return (
      <div className="daily-home" data-home-ready>
          <>
            <div className="daily-topbar">
              <div className="daily-segmented" role="group" aria-label="Study language">
                <button
                  type="button"
                  className="daily-seg-btn"
                  aria-pressed={lane === "cantonese"}
                  onClick={() => switchLane("cantonese")}
                >
                  HK Cantonese
                </button>
                <button
                  type="button"
                  className="daily-seg-btn"
                  aria-pressed={lane === "mandarin"}
                  onClick={() => switchLane("mandarin")}
                >
                  Taiwan Mandarin
                </button>
              </div>
            </div>
            <section className="journey" aria-label="Course roadmap">
              <a className="daily-roadmap" href={roadmap} aria-label="Full roadmap">
                <div>
                  <h2>{shortCourse(model.course.title)} roadmap</h2>
                  <p>
                    {model.lessonsDone} of {model.lessonsTotal} lessons complete
                  </p>
                </div>
                <span>
                  Full map <Icon name="arrow" />
                </span>
              </a>
              <progress
                max={model.lessonsTotal || 1}
                value={model.lessonsDone}
                aria-label="Course lessons complete"
              />
              <div className="trail">
                {previous && step(previous, true)}
                <section className="daily-hero">
                  <button
                    type="button"
                    className="daily-critter-btn"
                    aria-label="Cycle companion animal"
                    onClick={() => {
                      setCritterOffset((n) => n + 1);
                      setCheerHero(true);
                      globalThis.setTimeout(() => setCheerHero(false), 900);
                    }}
                  >
                    <SproutCritter id={heroCritter} size={64} mood={cheerHero ? "cheer" : "idle"} />
                  </button>
                  <div className="daily-hero-text">
                    <p className="daily-eyebrow">
                      {data.start
                        ? "You’re here · Stop " + (data.start.stop.index + 1)
                        : "Course review"}
                      {short
                        ? " · 3 min"
                        : nextLesson?.minutes
                          ? " · " + nextLesson.minutes + " min"
                          : ""}
                    </p>
                    <h1 tabIndex={-1}>
                      {nextLesson?.title ??
                        (data.selected.lessonsTotal
                          ? "All saved lessons complete"
                          : "No saved lessons yet")}
                    </h1>
                    {data.start && (
                      <p className="daily-muted">
                        {short
                          ? short.done + " of " + short.total + " rounds watched"
                          : data.start.stop.done +
                            " of " +
                            data.start.stop.total +
                            " lessons done here"}
                      </p>
                    )}
                  </div>
                  <a
                    className="daily-btn daily-btn-primary"
                    href={
                      nextLesson?.href ??
                      (data.selected.lessonsTotal ? reviewHref : nextRoot + "/courses")
                    }
                  >
                    {short
                      ? "Play a short round"
                      : nextLesson
                        ? data.selected.recentAt
                          ? "Continue lesson"
                          : "Start lesson"
                        : data.selected.lessonsTotal
                          ? "Review what you learned"
                          : "Browse courses"}{" "}
                    <Icon name="arrow" />
                  </a>
                </section>
                {later.map((item) => step(item))}
              </div>
            </section>
          </>
      </div>
  );
}
