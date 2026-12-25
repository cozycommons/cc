import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import {
  ExamplesIndex,
  WatchClipV3,
  type FeedCard,
  type FeedManifest,
  type WatchLineV3,
  type WatchWordV3,
} from "../../../src/contracts/watch.ts";
import type { ReadingMode } from "../../../src/contracts/words.ts";
import { EASIER_SPEED, type TunerNudge } from "../adaptive/tuner";
import { TunerPill } from "../adaptive/TunerPill";
import { useWatchTuner } from "../adaptive/useWatchTuner";
import { fetchFridgeJson, fetchOptionalFridgeJson, peekFridgeTicket, prefetchFridgeFiles, safeFridgeMemberUrl } from "../fridgeData";
import { spokenNodeIds } from "../graph/core";
import { usePublished } from "../graph/feed";
import { coursesOf } from "../graph/model";
import {
  isClipOffline,
  markClipPlayed,
  registerOfflineLibrary,
  subscribeOfflinePack,
} from "../offline/offlinePack";
import type { ClipFocus, ShellProps } from "../shell";
import { BlobPool } from "./blobPool";
import { canShadow, ClipSlide } from "./ClipSlide";
import { pageAt, resumeMs } from "./cues";
import {
  examplesFor,
  feedCards,
  filterOptions,
  multiPatternFilter,
  type CustomPatternFilter,
  type ExampleRef,
  type FeedFilter,
} from "./feed";
import { fetchFridgeBlob } from "./fridgeBlob";
import type { Speed } from "./Rail";
import { createSnippetPlayer, type Snippet } from "./snippet";
import { useVocabulary, type WordTarget } from "./useVocabulary";
import { WordPopover } from "./WordPopover";

export interface WatchFeedProps extends ShellProps {
  active: boolean;
  feed: FeedManifest;
  baseUrl: string;
  libraryId: string;
  libraryLabel: string;
  earBand: number | null;
  focus: ClipFocus | null;
  onOpenCourses: () => void;
}

interface Lookup {
  target: WordTarget;
  resumeAt: number;
}

const WARM_AHEAD = 5;
const NOTICE_MS = 3200;
const LOOKUP_GAP = 8;
const slotOf = (index: number) => ((index % 3) + 3) % 3;
const windowAround = (index: number) => [index, index + 1, index + 2, index - 1];

function silence(video: HTMLVideoElement | null | undefined) {
  if (!video) return;
  video.muted = true;
  video.pause();
}

function attach(video: HTMLVideoElement, url: string | undefined) {
  if ((video.getAttribute("src") ?? undefined) === url) return;
  delete video.dataset.ready;
  if (url) video.src = url;
  else {
    video.removeAttribute("src");
    video.load();
  }
}

export function WatchFeed({
  active,
  feed,
  baseUrl,
  libraryId,
  libraryLabel,
  earBand,
  focus,
  lane,
  prefs,
  onPrefsChange,
  onOpenClip,
  onOpenCourseLesson,
  onOpenCourses,
  onShadow,
  onStateChanged,
}: WatchFeedProps) {
  const kidsOnly = prefs.audience_preset === "kids";
  const [picked, setPicked] = useState<FeedFilter>("all");
  const [customFilter, setCustomFilter] = useState<CustomPatternFilter | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [seenFocus, setSeenFocus] = useState<ClipFocus | null>(null);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [paused, setPaused] = useState(false);
  const [sound, setSound] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [chosenSpeed, setChosenSpeed] = useState<Speed | null>(null);
  const [clips, setClips] = useState<ReadonlyMap<string, WatchClipV3 | "failed">>(new Map());
  const [portraits, setPortraits] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [examples, setExamples] = useState<ExamplesIndex | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [, setOfflineRevision] = useState(0);
  const [, redraw] = useState(0);
  const { graph } = usePublished(libraryId).published;

  const tuner = useWatchTuner({ lane, earBand, clips });
  const options = useMemo(
    () => filterOptions({ feed, lane, kidsOnly, customFilter }),
    [feed, lane, kidsOnly, customFilter],
  );
  const filter = options.some((option) => option.value === picked) ? picked : options[0].value;
  const cards = useMemo(() => {
    const listed = feedCards({
      feed,
      lane,
      kidsOnly,
      filter,
      earBand: tuner.tunedBand,
      adaptiveDirection: tuner.adaptiveDirection,
    });
    const pinned = feed.clips.find((card) => card.clipId === pinnedId);
    return pinned && !listed.includes(pinned) ? [pinned, ...listed] : listed;
  }, [feed, lane, kidsOnly, filter, tuner.tunedBand, tuner.adaptiveDirection, pinnedId]);
  const index = Math.max(0, cards.findIndex((card) => card.clipId === currentId));
  const card: FeedCard | undefined = cards[index];
  const speed: Speed = chosenSpeed ?? (tuner.tunedBand === 1 ? 0.75 : 1);

  if (focus !== seenFocus) {
    setSeenFocus(focus);
    const target = focus && feed.clips.find((candidate) => candidate.clipId === focus.clipId);
    if (target && (!kidsOnly || target.kidSafe)) {
      const multiIds = focus.patternIds?.filter(Boolean) ?? [];
      if (multiIds.length > 0 && (multiIds.length > 1 || focus.filterLabel)) {
        const nextCustom: CustomPatternFilter = {
          patternIds: multiIds,
          label: focus.filterLabel ?? `My Focus (${multiIds.length})`,
        };
        setCustomFilter(nextCustom);
        setPicked(multiPatternFilter(multiIds));
        setPinnedId(target.clipId);
      } else {
        setCustomFilter(null);
        const singleId = multiIds[0] ?? focus.patternId;
        const filtered = options.find((option) => option.value === `pattern:${singleId}`);
        if (filtered) setPicked(filtered.value);
        else if (!cards.includes(target)) setPicked("all");
        if (filtered || !cards.includes(target)) setPinnedId(target.clipId);
      }
      setCurrentId(target.clipId);
      setLookup(null);
      setPaused(false);
    }
  }

  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const videos = useRef<(HTMLVideoElement | null)[]>([null, null, null]);
  const wantsPlay = useRef(false);
  const indexRef = useRef(index);
  const soughtFocus = useRef<ClipFocus | null>(null);
  const requested = useRef(new Set<string>());
  const readingScaffold = useRef<ReadingMode>("both");
  if (prefs.reading_mode !== "hanzi") readingScaffold.current = prefs.reading_mode;
  const [snippet] = useState(createSnippetPlayer);
  const [lifetime] = useState(() => new AbortController());
  const [pool] = useState(
    () =>
      new BlobPool(
        (path, signal) => fetchFridgeBlob(libraryId, path, signal, { label: libraryLabel }),
        () => redraw((count) => count + 1),
      ),
  );

  useEffect(() => {
    registerOfflineLibrary(libraryId, libraryLabel);
    return subscribeOfflinePack(() => setOfflineRevision((count) => count + 1));
  }, [libraryId, libraryLabel]);

  useEffect(() => {
    if (active && card?.clipId) {
      markClipPlayed(card.clipId);
    }
  }, [active, card?.clipId]);

  const vocabulary = useVocabulary(libraryLabel, { active, onChanged: onStateChanged, onError: setNotice });
  const urlFor = (path: string) => safeFridgeMemberUrl(peekFridgeTicket(libraryId)?.base_url ?? baseUrl, path);
  const isPortrait = (target: FeedCard) => {
    const measured = portraits.get(target.clipId);
    if (measured !== undefined) return measured;
    const clip = clips.get(target.clipId);
    return clip !== undefined && clip !== "failed" && clip.video.height > clip.video.width;
  };
  const currentVideo = useCallback(() => videos.current[slotOf(indexRef.current)], []);
  const videoUrl = card && pool.url(card.videoPath);
  const playing = active && visible && !paused && !lookup && videoUrl !== undefined;

  useEffect(
    () => () => {
      lifetime.abort();
      pool.want([]);
      snippet.stop();
    },
    [lifetime, pool, snippet],
  );

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const loadClip = useCallback((target: FeedCard) => {
    if (requested.current.has(target.clipId)) return;
    requested.current.add(target.clipId);
    const { signal } = lifetime;
    const settle = (clip: WatchClipV3 | "failed") => {
      if (signal.aborted) return;
      if (clip === "failed") requested.current.delete(target.clipId);
      setClips((now) => new Map(now).set(target.clipId, clip));
    };
    fetchFridgeJson<unknown>(libraryId, target.clipPath, { signal, label: libraryLabel }).then(
      ({ data }) => {
        const parsed = WatchClipV3.safeParse(data);
        settle(parsed.success && parsed.data.id === target.clipId ? parsed.data : "failed");
      },
      () => settle("failed"),
    );
  }, [libraryId, libraryLabel, lifetime]);

  useEffect(() => {
    const around = windowAround(index).flatMap((position) => cards[position] ?? []);
    pool.want(around.map((near) => near.videoPath));
    for (const near of around) if (!clips.has(near.clipId)) loadClip(near);
    const ahead = cards.slice(index + 1, index + 1 + WARM_AHEAD);
    void prefetchFridgeFiles(libraryId, ahead.flatMap((next) => [next.clipPath, next.posterPath, next.videoPath]));
  }, [cards, index, clips, libraryId, loadClip, pool]);

  useLayoutEffect(() => {
    indexRef.current = index;
    for (const position of [index - 1, index, index + 1]) {
      const video = videos.current[slotOf(position)];
      if (!video) continue;
      const near = cards[position];
      attach(video, near && pool.url(near.videoPath));
      video.defaultPlaybackRate = speed;
      video.playbackRate = speed;
      if (position === index) continue;
      silence(video);
      if (video.currentTime > 0) video.currentTime = 0;
    }
  });

  useEffect(() => {
    wantsPlay.current = playing;
    const video = currentVideo();
    if (!video) return;
    if (!playing) {
      video.pause();
      if (!active || !visible) video.muted = true;
      return;
    }
    video.muted = !sound;
    video.play().catch((error: unknown) => {
      if (!(error instanceof DOMException) || error.name !== "NotAllowedError" || !wantsPlay.current) return;
      if (sound) setSound(false);
      else setPaused(true);
    });
  }, [playing, sound, index, videoUrl, active, visible, currentVideo]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) {
        for (const video of videos.current) silence(video);
        snippet.stop();
      }
      setVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [snippet]);

  useEffect(() => {
    if (!active) snippet.stop();
  }, [active, snippet]);

  const currentClip = card ? clips.get(card.clipId) : undefined;
  useEffect(() => {
    if (!focus?.lineId || soughtFocus.current === focus) return;
    if (!currentClip || currentClip === "failed" || currentClip.id !== focus.clipId || !videoUrl) return;
    soughtFocus.current = focus;
    const line = currentClip.lines.find((candidate) => candidate.id === focus.lineId);
    const video = currentVideo();
    if (line && video) video.currentTime = line.startMs / 1000;
  }, [focus, currentClip, videoUrl, currentVideo]);

  const pageHeight = () => scroller.current?.querySelector<HTMLElement>(".wt-slide")?.offsetHeight ?? 0;

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !active) return;
    const settle = () => {
      const height = pageHeight();
      if (height > 0) element.scrollTop = indexRef.current * height;
    };
    settle();
    const observer = new ResizeObserver(settle);
    observer.observe(element);
    return () => observer.disconnect();
  }, [cards, active, seenFocus]);

  function measure(video: HTMLVideoElement) {
    const source = video.getAttribute("src");
    const measured = cards.find((candidate) => pool.url(candidate.videoPath) === source);
    if (!source || !measured || video.videoWidth === 0) return;
    setPortraits((now) => new Map(now).set(measured.clipId, video.videoHeight > video.videoWidth));
  }

  function onScroll() {
    const height = pageHeight();
    if (!active || !scroller.current || height === 0) return;
    const next = Math.min(cards.length - 1, pageAt(scroller.current.scrollTop, height, indexRef.current));
    if (next === indexRef.current) return;
    const outgoingCard = cards[indexRef.current];
    tuner.commitClip(outgoingCard);
    const outgoing = currentVideo();
    silence(outgoing);
    if (outgoing) outgoing.currentTime = 0;
    snippet.stop();
    indexRef.current = next;
    setCurrentId(cards[next].clipId);
    tuner.resetClip(cards[next].clipId);
    setLookup(null);
    setPaused(false);
  }

  function unlock() {
    if (sound) return;
    for (const video of videos.current) {
      if (!video) continue;
      void video.play().catch(() => undefined);
      if (video !== currentVideo()) video.pause();
    }
    setSound(true);
  }

  function onSound() {
    unlock();
    const video = currentVideo();
    if (video) video.muted = false;
    if (lookup) closeLookup();
    setPaused(false);
  }

  function onStage() {
    if (lookup) closeLookup();
    else if (!sound && !paused) onSound();
    else setPaused(!paused);
  }

  const playSnippet = (clip: Snippet) =>
    void snippet.play(clip).catch(() => setNotice("Could not play this. Try again."));

  function playWord({ clip, line, word }: WordTarget) {
    const url = pool.url(clip.video.path);
    if (url) return playSnippet({ url, fromMs: word.startMs, toMs: word.endMs, rate: speed });
    const lineUrl = urlFor(line.audio.path);
    const shift = line.audio.leadMs - line.startMs;
    if (lineUrl) playSnippet({ url: lineUrl, fromMs: word.startMs + shift, toMs: word.endMs + shift, rate: speed });
  }

  const recordReplay = useCallback(() => tuner.recordReplay(card?.clipId), [tuner, card?.clipId]);

  function openWord(clip: WatchClipV3, activeLine: WatchLineV3, line: WatchLineV3, word: WatchWordV3) {
    unlock();
    currentVideo()?.pause();
    tuner.recordWordTap(clip.id, word.lexKey);
    const target: WordTarget = { clip, line, word, entry: clip.lexicon[word.lexKey] };
    setLookup({ target, resumeAt: resumeMs(activeLine, line) });
    playWord(target);
    if (!examples) {
      fetchOptionalFridgeJson(libraryId, "examples.json", { signal: lifetime.signal, label: libraryLabel }).then(
        (data) => {
          const parsed = ExamplesIndex.safeParse(data);
          if (parsed.success) setExamples(parsed.data);
        },
        () => undefined,
      );
    }
  }

  const closeLookup = useCallback(() => {
    snippet.stop();
    if (!lookup) return;
    const video = currentVideo();
    if (video) video.currentTime = lookup.resumeAt / 1000;
    setLookup(null);
    setPaused(false);
  }, [lookup, snippet, currentVideo]);

  useEffect(() => {
    if (!lookup || !active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) closeLookup();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [lookup, active, closeLookup]);

  const pickedWordId = lookup?.target.word.id ?? null;
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const deck = element.querySelector<HTMLElement>('[data-current="true"] .wt-deck');
    const lines = deck?.querySelector(".wt-lines");
    const pop = element.querySelector(".wt-pop");
    const word = deck?.querySelector("[data-picked]");
    const line = word?.closest(".wt-line");
    if (!pop || !deck || !lines || !word || !line || deck.closest('[data-orientation="portrait"]')) {
      element.querySelectorAll<HTMLElement>(".wt-deck").forEach((lifted) => lifted.style.removeProperty("--wt-lift"));
      return;
    }
    const origin = lines.getBoundingClientRect().top;
    const room = pop.getBoundingClientRect().top - LOOKUP_GAP - deck.getBoundingClientRect().top;
    const lineBox = line.getBoundingClientRect();
    const showLine = Math.min(lineBox.bottom - origin - room, lineBox.top - origin);
    const showWord = word.getBoundingClientRect().bottom - origin - room;
    deck.style.setProperty("--wt-lift", `${Math.max(0, showLine, showWord)}px`);
  }, [pickedWordId]);

  function choose(value: FeedFilter) {
    tuner.commitClip(card);
    if (!value.startsWith("patterns:")) setCustomFilter(null);
    setPicked(value);
    setPinnedId(null);
    setCurrentId(null);
    tuner.resetClip("");
    setLookup(null);
    setPaused(false);
    snippet.stop();
    silence(currentVideo());
  }

  const activeNudge = tuner.nudgeFor(card, currentClip, speed);

  function handleNudgeAction(action: "accept" | "dismiss", nudge: TunerNudge) {
    tuner.actOnNudge(action, nudge, card, currentClip, speed);
    if (action === "accept") {
      if (nudge.direction === "easier" && nudge.suggestedSpeed === EASIER_SPEED) {
        setChosenSpeed(EASIER_SPEED);
      } else if (nudge.direction === "harder" && speed < 1) {
        setChosenSpeed(1);
      }
    }
  }

  function openShadow(clip: WatchClipV3, line: WatchLineV3) {
    currentVideo()?.pause();
    snippet.stop();
    setPaused(true);
    setLookup(null);
    onShadow({
      lane: clip.lane,
      text: line.text,
      english: line.english,
      syllables: line.words.flatMap((word) =>
        word.syllables.map(({ char, reading, tone, asrOk, startMs, endMs }) => ({
          char,
          reading,
          tone,
          asrOk,
          startMs: startMs - line.startMs,
          endMs: endMs - line.startMs,
        })),
      ),
      audio: {
        ref: { label: libraryLabel, path: line.audio.path },
        leadMs: line.audio.leadMs,
        durationMs: line.audio.durationMs,
      },
      f0: line.f0,
      courseRefs: clip.courseRefs,
      nodeIds: spokenNodeIds(line.words.map((word) => word.lexKey), line.patternIds, graph),
    });
  }

  function retry(target: FeedCard) {
    pool.retry(target.videoPath);
    if (clips.get(target.clipId) !== "failed") return;
    setClips((now) => {
      const next = new Map(now);
      next.delete(target.clipId);
      return next;
    });
  }

  if (!card) {
    return (
      <section className="sf-empty" aria-labelledby="watch-heading">
        <h1 id="watch-heading">No {kidsOnly && "kids "}clips in {lane === "cantonese" ? "Cantonese" : "Mandarin"} yet</h1>
        <Button className="sf-btn" onClick={onOpenCourses}>Open your courses</Button>
      </section>
    );
  }

  const target = lookup?.target;
  return (
    <section ref={root} className="wt-root" data-lookup={lookup !== null} aria-labelledby="watch-heading">
      <h1 id="watch-heading" className="wt-hidden">Watch</h1>
      <div ref={scroller} className="wt-feed" tabIndex={-1} onScroll={onScroll} data-testid="watch-feed">
        {cards.map((item, position) => {
          if (Math.abs(position - index) > 1) return <div key={item.clipId} className="wt-slide" aria-hidden="true" />;
          const clip = clips.get(item.clipId);
          const current = position === index;
          return (
            <ClipSlide
              key={item.clipId}
              card={item}
              clip={clip && clip !== "failed" ? clip : null}
              posterUrl={urlFor(item.posterPath)}
              portrait={isPortrait(item)}
              current={current}
              playing={current && playing}
              paused={current && paused}
              sound={sound}
              failed={clip === "failed" || pool.failed(item.videoPath)}
              offlineReady={isClipOffline(libraryLabel, item.clipId)}
              speed={speed}
              prefs={prefs}
              pickedId={current ? pickedWordId : null}
              vocabulary={vocabulary}
              getVideo={currentVideo}
              onStage={onStage}
              onSound={onSound}
              onRetry={() => retry(item)}
              onReplay={current ? recordReplay : undefined}
              onWord={openWord}
              onDismiss={closeLookup}
              onReadings={() =>
                void onPrefsChange({ reading_mode: prefs.reading_mode === "hanzi" ? readingScaffold.current : "hanzi" })
              }
              onSpeed={setChosenSpeed}
              onShadow={openShadow}
              onOpenCourse={onOpenCourseLesson}
            />
          );
        })}
        {[0, 1, 2].map((slot) => {
          const position = [index - 1, index, index + 1].find((candidate) => slotOf(candidate) === slot) ?? index;
          const shown = cards[position];
          return (
            <video
              key={slot}
              ref={(element) => {
                videos.current[slot] = element;
              }}
              className="wt-video"
              style={{ "--wt-index": Math.max(0, position) } as React.CSSProperties}
              data-slot-index={slot}
              data-orientation={shown && isPortrait(shown) ? "portrait" : "landscape"}
              playsInline
              loop
              preload="auto"
              aria-hidden="true"
              tabIndex={-1}
              onLoadedMetadata={(event) => measure(event.currentTarget)}
              onLoadedData={(event) => {
                event.currentTarget.dataset.ready = "true";
              }}
              onPause={(event) => {
                const video = event.currentTarget;
                if (video === currentVideo() && video.paused && wantsPlay.current && !document.hidden) setPaused(true);
              }}
            />
          );
        })}
      </div>

      <SegmentedControl
        className="wt-pills"
        aria-label="Clips"
        value={filter}
        onValueChange={(value) => {
          const next = options.find((option) => option.value === value);
          if (next) choose(next.value);
        }}
      >
        {options.map((option) => (
          <SegmentedControlItem key={option.value} value={option.value}>{option.label}</SegmentedControlItem>
        ))}
      </SegmentedControl>

      {target && (
        <WordPopover
          target={target}
          opts={prefs.display_opts}
          readingMode={prefs.reading_mode}
          graph={graph}
          examples={examplesFor(examples, { feed, lexKey: target.word.lexKey, clipId: target.clip.id, kidsOnly })}
          course={coursesOf(graph, [`word:${target.word.lexKey}`])[0]}
          vocabulary={vocabulary}
          onReplay={() => playWord(target)}
          onPlayExample={(ref: ExampleRef) => {
            const url = urlFor(ref.audioPath);
            if (url) playSnippet({ url });
          }}
          onOpenExample={(ref) => onOpenClip({ clipId: ref.clipId, lineId: ref.lineId })}
          onShadow={canShadow(target.line) ? () => openShadow(target.clip, target.line) : null}
          onOpenCourse={onOpenCourseLesson}
          onClose={closeLookup}
        />
      )}
      {activeNudge && !lookup && (
        <TunerPill
          nudge={activeNudge}
          onAccept={(nudge) => handleNudgeAction("accept", nudge)}
          onDismiss={(nudge) => handleNudgeAction("dismiss", nudge)}
        />
      )}
      {notice && <div className="wt-notice" role="status">{notice}</div>}
    </section>
  );
}
