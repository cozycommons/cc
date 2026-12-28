import { lazy, useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { X } from "lucide-react";
import type { BiteFeedback, RecentBite } from "../../../src/contracts/table.ts";
import { lexKeyOf } from "../../../src/contracts/watch.ts";
import { labelOf, langTag } from "../languages";
import type { EarCard, FridgeLibraryItem } from "../api";
import { Avatar, companionOf } from "../Avatar";
import { Critter } from "../critters/Critter";
import { graphApi } from "../clients/graph";
import { usePublished } from "../graph/feed";
import { LazyBoundary } from "../LazyBoundary";
import { useLevels, useSaidBack } from "../level/useLevels";
import { learnerStorage } from "../learnerStorage";
import type { LibrarySection } from "../navigation";
import type { ShadowRequest, ShellProps } from "../shell";
import { StoryChapter, StoryDoor, StoryStage } from "../story";
import { cardOf, storyKey } from "../story/catalog";
import { doorOf, nextStory, useStoryProgress, wordsMet, type Learner } from "../story/progress";
import { BitePlayer } from "../table/BitePlayer";
import { receipt } from "../table/bites";
import { recordBite } from "../table/client";
import { openPool } from "../table/openBites";
import { SeatForm } from "../table/SeatForm";
import { useTable, type Playing } from "../table/useTable";
import "../table/table.css";
import { Surface } from "../theme/Surface";
import { FamilyStrip } from "./FamilyStrip";
import "./journey.css";
import { NextStop } from "./NextStop";
import { ProgressPanel } from "./ProgressPanel";
import { ClipRail, CourseRail, ShowRail } from "./Rails";
import { Road, stateNames, StopStone } from "./Road";
import { StopDetails, type StopActions } from "./StopDetails";
import { stopLinksFor } from "./stopLinks";
import { chapters, journeyOf, markKey, type Stop, type StopProgress } from "./stops";
import { Today } from "./Today";
import { lessonsDoneIn, useCourses } from "./useCourses";
import { useLearnedWords, useProgress } from "./useProgress";

const PlayCorner = lazy(() => import("../kids/PlayCorner").then((m) => ({ default: m.PlayCorner })));

export interface JourneyViewProps extends ShellProps {
  feedLibrary: FridgeLibraryItem | null | undefined;
  fridgeFailed: boolean;
  /** The list came from Fridge on this visit, not from the copy kept on the device. */
  fridgeLive: boolean;
  courseItems: FridgeLibraryItem[] | null;
  screening: FridgeLibraryItem | null;
  completedLessons: readonly string[];
  cards: readonly EarCard[] | null;
  reviews: number;
  recentBites: readonly RecentBite[];
  onBitePlayed: (bite: RecentBite) => void;
  onOpenCourse: (courseId: string) => void;
  onOpenLibrary: (section: LibrarySection) => void;
  onOpenShow: (id: string) => void;
  onOpenWatch: () => void;
  joinToken: string | null;
  onJoinHandled: () => void;
  onOpenOnboarding: () => void;
  onOpenGraph: (nodeId: string | null) => void;
  /** The check just ended with "Start here", so the first thing opens by itself. */
  startNow: boolean;
  onStarted: () => void;
}

// Counted from page load. The minimum lets files that are already loaded settle when Home opens again.
const BITES_WAIT_MS = 1_200;
const BITES_MIN_WAIT_MS = 300;
/** Long enough for the bites to be picked again with the new levels. */
const START_BITE_MS = 60;
const views = ["simple", "detailed"] as const;
type RoadView = (typeof views)[number];
const viewNames: Record<RoadView, string> = { simple: "Simple", detailed: "Detailed" };
const viewKey = (userId: string | null) => `sprout:${userId}:journey-view`;

export function JourneyView({
  lane,
  userId,
  prefs,
  onPrefsChange,
  onOpenClip,
  onOpenCourseLesson,
  onShadow,
  onStateChanged,
  feedLibrary,
  fridgeFailed,
  fridgeLive,
  courseItems,
  screening,
  completedLessons,
  cards,
  reviews,
  recentBites,
  onBitePlayed,
  onOpenCourse,
  onOpenLibrary,
  onOpenShow,
  onOpenWatch,
  joinToken,
  onJoinHandled,
  onOpenOnboarding,
  onOpenGraph,
  startNow,
  onStarted,
}: JourneyViewProps) {
  const { published, ready, retry } = usePublished(feedLibrary === null ? null : feedLibrary?.library_id);
  const { graph, feed } = published;
  const courses = useCourses(courseItems, userId, completedLessons);
  const progress = useProgress(graph);
  const words = useLearnedWords(lane, cards);
  const { masteryOf } = progress;
  const { levels, plan, shownMouth, newWordsWait, day: localDay, report } = useLevels();
  const saidBack = useSaidBack();
  const road = journeyOf(lane, prefs.journey_marks, masteryOf, shownMouth);
  const active = road.find((entry) => entry.state === "active") ?? null;
  const travelled = road.filter(({ state }) => state === "done" || state === "known").length;
  const [companion, kidsOnly] = [companionOf(prefs), prefs.audience_preset === "kids"];

  const [stories, saveStory] = useStoryProgress(userId, prefs, onPrefsChange);
  const [storyId, setStoryId] = useState<string | null>(null);
  // Without a check, a learner who is already on the road is not taken back to the first word.
  const missions = levels?.check ? plan!.missions : Math.max(plan?.missions ?? 1, travelled > 0 ? 2 : 1);
  const placed = Boolean(levels?.check) || progress.settled;
  const learner: Learner = { lane, kids: kidsOnly, missions };
  const door = placed ? doorOf(learner, stories, localDay) : null;
  const next = placed ? nextStory(learner, stories) : null;
  // The road begins with its stories, so no stop is "next" while a story is.
  const journey = next ? road.map((entry) => (entry.state === "active" ? { ...entry, state: "upcoming" as const } : entry)) : road;
  const nextStop = next ? null : active;
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), Math.max(BITES_MIN_WAIT_MS, BITES_WAIT_MS - performance.now()));
    return () => clearTimeout(timer);
  }, []);
  const loaded = ready && !published.failed && progress.settled;
  const offered = loaded || waited || fridgeFailed || published.failed;
  const table = useTable({
    lane,
    userId,
    prefs,
    companion,
    bites: published.bites,
    ready: offered,
    // The first bites wait for the starting check, which may change them.
    settled: loaded && fridgeLive && prefs.onboarding_completed,
    prefer: (active?.stop[lane].nodes ?? []).flatMap((id) =>
      id.startsWith("pattern:") && masteryOf(id) === 0 ? [id.slice("pattern:".length)] : [],
    ),
    known: journey.flatMap(({ stop, state }) =>
      state === "assumed" ? stop[lane].nodes.flatMap((id) => (id.startsWith("pattern:") ? [id.slice("pattern:".length)] : [])) : [],
    ),
    met: wordsMet(lane, stories),
    recent: recentBites,
    oldFirst: newWordsWait,
  });
  const [playing, setPlaying] = useState<Playing | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [view, setView] = useState<RoadView>(() =>
    learnerStorage.getItem(viewKey(userId)) === "detailed" ? "detailed" : "simple",
  );

  const mine = userId ?? "me";
  const day = table.current;
  const finished = day !== null && day.completions.filter((entry) => entry.userId === mine).length >= 3;
  const shown = journey.find((entry) => entry.stop.id === opened) ?? null;
  if (playing && day && playing.tableId !== day.id) setPlaying(null);

  const heading = useRef<HTMLHeadingElement>(null);
  const played = useRef(false);
  useEffect(() => {
    if (!playing && played.current) heading.current?.focus({ preventScroll: true });
    played.current = playing !== null;
  }, [playing]);

  const record = ({ bite, day: on }: Playing, feedback?: BiteFeedback) =>
    recordBite({ bite_id: bite.id, lane: bite.lane, day: on, ...(feedback ? { feedback } : {}) });

  const playingKey = playing && `${playing.day} ${playing.bite.id}`;
  useEffect(() => {
    if (!playing) return;
    onBitePlayed({ id: playing.bite.id, day: playing.day });
    void record(playing).catch(() => undefined);
  }, [playingKey]);

  const [opening, setOpening] = useState(false);
  async function play(slot: number) {
    if (opening) return;
    table.clearProblem();
    setOpening(true);
    setPlaying(await table.start(slot));
    setOpening(false);
  }

  /** The day's first open bite, which may change until the bites have loaded. */
  const startAt = offered && day
    ? [1, 2, 3].find((slot) => table.open(slot) && !day.completions.some((entry) => entry.userId === mine && entry.slot === slot))
    : undefined;
  const startBite = startAt && table.open(startAt)?.bite.id;
  const start = useRef(() => {});
  start.current = () => {
    onStarted();
    if (next) setStoryId(next.id);
    else if (startAt) void play(startAt);
  };
  useEffect(() => {
    if (!startNow || !placed || (!next && !startBite)) return;
    // The bites are chosen again right after the check, so the last choice is the one that opens.
    const timer = setTimeout(() => start.current(), next ? 0 : START_BITE_MS);
    return () => clearTimeout(timer);
  }, [startNow, placed, next?.id, startBite]);

  async function credit(nodes: readonly string[]) {
    await Promise.allSettled(nodes.map((id) => graphApi.event(id, "recognized")));
    await progress.refresh();
  }

  function finish({ slot, day: on, bite }: Playing, score: number | null) {
    void table.finish(slot, on, score);
    void credit([
      ...bite.patternTags.map((id) => `pattern:${id}`),
      ...(bite.kind === "tone_pair" ? [`tone_pair:${bite.id}`] : []),
    ]);
  }

  /** A finished story has taught its words. Which road stop they lead to is for the road to say. */
  function finishStory(id: string) {
    const card = cardOf(id);
    saveStory(storyKey(card, lane), { done: localDay, reply: undefined, replyOn: undefined, waits: undefined });
    void credit([
      ...(card.words[lane] ?? []).map(({ text, reading }) => `word:${lexKeyOf({ lane, word: text, reading })}`),
      ...(card.tonePairs ?? []).map((pair) => `tone_pair:${pair}`),
    ]);
  }

  function mark({ stop }: StopProgress, value: "known" | "skipped" | null) {
    const { [markKey(stop, lane)]: _, ...rest } = prefs.journey_marks;
    void onPrefsChange({ journey_marks: value ? { ...rest, [markKey(stop, lane)]: value } : rest });
    if (value === "known") void credit(stop[lane].nodes);
    if (value) setOpened(null);
  }

  const say = (request: ShadowRequest) => onShadow({ ...request, onProgress: () => void progress.refresh() });
  const linksFor = (stop: Stop) =>
    stopLinksFor(stop, lane, { graph, feed, kidsOnly, models: courses.models, completedIds: courses.completedIds });
  const actions: StopActions = {
    lane,
    prefs,
    masteryOf,
    linksFor,
    onWatch: onOpenClip,
    onSay: (request) => {
      setOpened(null);
      say(request);
    },
    onGraph: onOpenGraph,
    onCourse: onOpenCourseLesson,
    onMark: mark,
  };

  if (joinToken) {
    return (
      <div className="jn-join">
        <span className="jn-join-buddy"><Critter id={companion} mood="wave" /></span>
        <h1>Join the family</h1>
        <p>Someone saved you a seat. Three short bites a day, together.</p>
        {table.problem && <p className="tb-problem" role="alert">{table.problem}</p>}
        <SeatForm
          action="Take my seat"
          askTableName={false}
          initialName={table.seatName}
          initialAvatar={companion}
          onSubmit={async (choice) => {
            if (await table.join(joinToken, choice)) onJoinHandled();
          }}
        />
        <Button className="jn-text" onClick={onJoinHandled}>Not now</Button>
      </div>
    );
  }

  const alert = table.problem && <p className="tb-problem" role="alert">{table.problem}</p>;

  if (playing && day) {
    return (
      <div className="tb">
        {alert}
        {playing.substituted && (
          <p className="tb-note">Today's bite cannot open on this device yet, so here is another one for now.</p>
        )}
        <BitePlayer
          key={`${playing.slot} ${playing.bite.id}`}
          bite={playing.bite}
          pool={openPool}
          feedLibrary={feedLibrary ?? null}
          receiptText={receipt(day, mine)}
          graph={graph}
          companion={companion}
          prefs={prefs}
          onShadow={onShadow}
          onOpenCourseLesson={onOpenCourseLesson}
          onProgress={() => void progress.refresh()}
          onFinish={(score) => finish(playing, score)}
          onFeedback={async (feedback) => {
            if (feedback !== "too_easy") await record(playing, feedback);
            if (feedback === "too_easy" || feedback === "too_hard") {
              await report({ line: playing.bite.kind === "speak" ? "mouth" : "ear", kind: feedback, item: playing.bite.id });
            }
          }}
          onUnavailable={() => setPlaying(table.open(playing.slot, true))}
          onClose={() => setPlaying(null)}
        />
      </div>
    );
  }

  return (
    <div className="jn">
      <h1 className="jn-hidden" ref={heading} tabIndex={-1}>Home</h1>
        {alert}
        {(door || Object.keys(stories).length > 0) && (
          <StoryDoor
            lane={lane}
            door={door}
            progress={stories}
            onSave={saveStory}
            onPlay={setStoryId}
            onReply={(id, answer) => {
              if (answer.id === "said") saidBack(`story:${id}`, true);
            }}
          />
        )}
        <Today
          lane={lane}
          day={day}
          mine={mine}
          stop={nextStop}
          first={!door}
          roadDone={!active}
          companion={companion}
          peek={table.open}
          onPlay={(slot) => void play(slot)}
          onOpenStop={setOpened}
          onOpenGraph={() => onOpenGraph(null)}
        />
      {opening && <p className="sf-offline" role="status">Opening {table.family ? "your family's" : "your"} bites.</p>}
      {published.failed || courses.failed ? (
        <p className="sf-offline" role="status">
          Some of your Fridge did not load. You can still start today.{" "}
          <Button
            onClick={() => {
              if (published.failed) retry();
              if (courses.failed) courses.retry();
            }}
          >
            Try again
          </Button>
        </p>
      ) : (
        waited && !ready && !fridgeFailed && (
          <p className="sf-offline" role="status">Your Fridge is slow today. Start with these bites while it catches up.</p>
        )
      )}
      {kidsOnly && (
        <LazyBoundary>
          <PlayCorner
            lane={lane}
            userId={userId}
            prefs={prefs}
            onPrefsChange={onPrefsChange}
            onOpenClip={onOpenClip}
            onOpenCourseLesson={onOpenCourseLesson}
            onShadow={onShadow}
            onStateChanged={onStateChanged}
          />
        </LazyBoundary>
      )}
      <FamilyStrip table={table} userId={userId} companion={companion} onPlay={(slot) => void play(slot)} onOpenOnboarding={onOpenOnboarding} />
      <CourseRail lane={lane} userId={userId} courses={courses} onOpenLesson={onOpenCourseLesson} onOpenCourse={onOpenCourse} />
      {feed && feedLibrary && (
        <ClipRail
          lane={lane}
          libraryId={feedLibrary.library_id}
          feed={feed}
          kidsOnly={kidsOnly}
          onOpenClip={onOpenClip}
          onOpenWatch={onOpenWatch}
        />
      )}
      {screening && !kidsOnly && (
        <ShowRail library={screening} onOpenShow={onOpenShow} onOpenShows={() => onOpenLibrary("movies")} />
      )}

      <section className="jn-main" aria-labelledby="jn-road">
        <header className="jn-road-head">
          <div>
            <h2 id="jn-road">{`Your ${labelOf(lane)} road`}</h2>
            <p>
              <progress max={journey.length} value={travelled} aria-label="Stops done" />
              {travelled} of {journey.length} stops
            </p>
          </div>
          <SegmentedControl
            className="sf-seg"
            aria-label="Road view"
            value={view}
            onValueChange={(value) => {
              const next = views.find((key) => key === value);
              if (!next) return;
              setView(next);
              learnerStorage.setItem(viewKey(userId), next);
            }}
          >
            {views.map((key) => (
              <SegmentedControlItem key={key} value={key}>{viewNames[key]}</SegmentedControlItem>
            ))}
          </SegmentedControl>
        </header>
        {progress.failed && (
          <p className="tb-problem" role="alert">
            Your progress could not be loaded.{" "}
            <Button className="jn-text" onClick={() => void progress.refresh()}>Retry</Button>
          </p>
        )}

        <StoryChapter lane={lane} kids={kidsOnly} companion={companion} progress={stories} next={next} onPlay={setStoryId} />
        <ProgressPanel lane={lane} lessons={lessonsDoneIn(courses.models, lane)} words={words} reviews={reviews} />

        {view === "simple" && nextStop && (
          <NextStop
            lane={lane}
            progress={nextStop}
            total={journey.length}
            links={linksFor(nextStop.stop)}
            onOpen={() => setOpened(nextStop.stop.id)}
            onWatch={onOpenClip}
            onCourse={onOpenCourseLesson}
          />
        )}
        {view === "simple" ? (
          <Road lane={lane} journey={journey} companion={companion} cheering={finished} onOpen={setOpened} />
        ) : (
          chapters.map((chapter, c) => (
            <section key={chapter.title} className="jn-chapter" aria-labelledby={`jn-detail-${c}`}>
              <header>
                <h3 id={`jn-detail-${c}`}><small>Chapter {c + 1}</small> {chapter.title}</h3>
                <p lang={langTag(lane)}>{chapter[lane]}</p>
              </header>
              {journey.filter(({ stop }) => chapter.stops.includes(stop)).map((entry) => (
                <article key={entry.stop.id} className="jn-card" data-state={entry.state} aria-labelledby={`jn-${entry.stop.id}`}>
                  <header>
                    <StopStone progress={entry} lane={lane} />
                    <div>
                      <h4 id={`jn-${entry.stop.id}`}>{entry.number}. {entry.stop.title}</h4>
                      <p>{entry.stop.blurb}</p>
                      <p className="jn-meta">
                        ~{entry.stop.minutes} min{entry.state !== "upcoming" && ` · ${stateNames[entry.state]}`}
                      </p>
                    </div>
                    {entry.state === "active" && <Avatar id={companion} size={40} mood={finished ? "cheer" : "idle"} />}
                  </header>
                  <StopDetails progress={entry} {...actions} />
                </article>
              ))}
            </section>
          ))
        )}
      </section>

      {storyId && (
        <StoryStage
          storyId={storyId}
          lane={lane}
          prefs={prefs}
          shelf={stories[storyKey({ id: storyId }, lane)]?.shelf ?? []}
          onShelf={(shelf) => saveStory(storyKey({ id: storyId }, lane), { shelf })}
          onFinish={() => finishStory(storyId)}
          onClose={() => setStoryId(null)}
        />
      )}

      <Dialog open={shown !== null} onOpenChange={(open) => { if (!open) setOpened(null); }}>
        <DialogBackdrop className="sf-scrim" />
        <DialogContent className="sf-sheet">
          <Surface name="paper" className="sf-sheet-body jn-sheet">
            {shown && (
              <>
                <div className="sf-sheet-head">
                  <DialogTitle>{shown.number}. {shown.stop.title}</DialogTitle>
                  <DialogClose className="sf-icon-btn" aria-label="Close stop">
                    <X size={20} aria-hidden="true" />
                  </DialogClose>
                </div>
                <DialogDescription className="jn-sheet-lead">
                  {shown.stop.blurb} ~{shown.stop.minutes} min
                </DialogDescription>
                <StopDetails progress={shown} {...actions} />
              </>
            )}
          </Surface>
        </DialogContent>
      </Dialog>
    </div>
  );
}
