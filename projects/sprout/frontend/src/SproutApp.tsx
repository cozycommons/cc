import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { ArrowLeft, House, Library, NotebookText, Play, Settings2, X, type LucideIcon } from "lucide-react";
import { defaultUserPrefs } from "../../src/contracts/defaults.ts";
import type { CheckInput, LaneLevels } from "../../src/contracts/levels.ts";
import type { RecentBite } from "../../src/contracts/table.ts";
import type { UserPrefs, UserPrefsPatch } from "../../src/contracts/words.ts";
import { dayOf } from "../../src/levels/days.ts";
import { readingModeFor } from "../../src/levels/start.ts";
import { DEFAULT_LANGUAGE, labelOf, starterLanguages } from "./languages";
import {
  fridgeApi,
  setAccountScope,
  sproutApi,
  type EarCard,
  type FridgeLibraryItem,
  type Lane,
  type OpenBank,
  type PhrasePack,
  type SproutState,
} from "./api";
import { companionOf } from "./Avatar";
import { userPrefsApi } from "./clients/userPrefs";
import { loadFridgePacks, warmFridgeCatalog, warmFridgePackAudio } from "./fridgeData";
import { forgetKept, keepLibraries, keptLibraries, setKeeper } from "./fridgeKeep";
import { Bubble, greeting } from "./critters/Bubble";
import { Critter } from "./critters/Critter";
import { Scene } from "./critters/Scene";
import { LazyBoundary } from "./LazyBoundary";
import { lazyView } from "./lazyView";
import { LevelsProvider, levelsNow, type LevelReport } from "./level/useLevels";
import { learnerStorage } from "./learnerStorage";
import { courseLibraries, CURRICULUM_LABEL, newestPerLabel, SCREENING_LABEL, WATCH_FEED_LABEL } from "./libraries";
import { sectionNames } from "./library/sections";
import { forgetJoin, librarySections, loadPlace, openedPlace, placeOf, savePlace, tabKeys, type Place, type TabKey } from "./navigation";
import { nativeBridge } from "./nativeBridge";
import { watchNativeUpdates } from "./nativeUpdates";
import { findCatalogLibrary } from "./roadmapModel";
import type { ClipFocus, CourseTarget, ShadowRequest, ShellProps } from "./shell";
import { BOOT_RETRY_MS, SIGNED_OUT_EVENT, useOnline } from "./steady";
import { Surface } from "./theme/Surface";
import { Unavailable } from "./Unavailable";
import type { CardsStatus } from "./words/WordsView";

const WatchView = lazyView(() => import("./watch/WatchView").then((module) => module.WatchView));
const JourneyView = lazyView(() => import("./journey/JourneyView").then((module) => module.JourneyView));
const WordsView = lazyView(() => import("./words/WordsView").then((module) => module.WordsView));
const GraphView = lazyView(() => import("./graph/GraphView").then((module) => module.GraphView));
const LibraryHub = lazyView(() => import("./library/LibraryHub").then((module) => module.LibraryHub));
const PracticeSection = lazyView(() => import("./library/PracticeSection").then((module) => module.PracticeSection));
const ShadowSheet = lazyView(() => import("./speech/ShadowSheet").then((module) => module.ShadowSheet));
const OnboardingModal = lazyView(() => import("./onboarding/OnboardingModal").then((module) => module.OnboardingModal));
const DisplaySheet = lazyView(() => import("./tone/DisplaySheet").then((module) => module.DisplaySheet));
const loadCourses = () => import("./courseProgress");
const tabViews = { journey: JourneyView, watch: WatchView, words: WordsView, library: LibraryHub };
const warmViews = [WatchView, JourneyView, WordsView, GraphView, LibraryHub, PracticeSection, ShadowSheet, OnboardingModal, DisplaySheet];
const WARM_CHUNKS_MS = 2_500;
const noLibraries: FridgeLibraryItem[] = [];
const noCards: EarCard[] = [];
const noBites: RecentBite[] = [];

type PackSource = "open" | "fridge";
type FridgeStatus = "loading" | "ready" | "absent" | "failed" | "retrying";

const tabNames: Record<TabKey, { name: string; Icon: LucideIcon }> = {
  journey: { name: "Home", Icon: House },
  watch: { name: "Watch", Icon: Play },
  words: { name: "Words", Icon: NotebookText },
  library: { name: "Library", Icon: Library },
};

const packSourceLabels: Record<PackSource, string> = {
  fridge: "YOUR PHRASE PACKS",
  open: "PHRASE PACKS",
};

const statusOf = (error: unknown) => (error && typeof error === "object" && "status" in error ? Number(error.status) : 0);

function savedSourceIdsOf(cards: readonly EarCard[]): ReadonlySet<string> {
  return new Set(cards.map((card) => card.source_id).filter((id): id is string => typeof id === "string" && id.length > 0));
}

function markSavedItems(packs: PhrasePack[], savedSourceIds: ReadonlySet<string>): PhrasePack[] {
  return packs.map((pack) => {
    const items = pack.items.map((item) => ({ ...item, in_review: savedSourceIds.has(item.id) }));
    return { ...pack, items, saved_count: items.filter((item) => item.in_review).length };
  });
}

export default function SproutApp() {
  const [state, setState] = useState<SproutState | null>(null);
  const [prefs, setPrefs] = useState<UserPrefs>(defaultUserPrefs);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [allCards, setAllCards] = useState<EarCard[] | null>(null);
  const [cardsStatus, setCardsStatus] = useState<CardsStatus>("loading");
  const learnerTurn = useRef(0);
  const [openPacks, setOpenPacks] = useState<PhrasePack[] | null>(null);
  const [fridgePacks, setFridgePacks] = useState<PhrasePack[] | null>(null);
  const [shelfFailed, setShelfFailed] = useState(false);
  const shelfOpenedRef = useRef(false);
  const [fridge, setFridge] = useState<FridgeStatus>("loading");
  const fridgeTurn = useRef(0);
  const fridgeRetries = useRef(0);
  const [fridgeList, setFridgeList] = useState<FridgeLibraryItem[] | null>(null);
  const fridgeItems = fridgeList ?? noLibraries;
  const [openBank, setOpenBank] = useState<OpenBank | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [place, setPlace] = useState<Place>({ tab: "journey", section: "courses" });
  const watchOpenedRef = useRef(false);
  if (place.tab === "watch") watchOpenedRef.current = true;
  const sheetsOpenedRef = useRef({ shadow: false, display: false });
  const [wordsView, setWordsView] = useState("words");
  const [graphNode, setGraphNode] = useState<string | null>(null);
  const [clipFocus, setClipFocus] = useState<ClipFocus | null>(null);
  const [courseTarget, setCourseTarget] = useState<CourseTarget | null>(null);
  const [showId, setShowId] = useState<string | null>(null);
  const [shadow, setShadow] = useState<ShadowRequest | null>(null);
  const [opened] = useState(openedPlace);
  const [joinToken, setJoinToken] = useState(opened.joinToken);
  const [displayOpen, setDisplayOpen] = useState(false);
  const [onboarding, setOnboarding] = useState<"auto" | "open" | "closed">("auto");
  const [startNow, setStartNow] = useState(false);
  if (shadow) sheetsOpenedRef.current.shadow = true;
  if (displayOpen) sheetsOpenedRef.current.display = true;
  const [loading, setLoading] = useState(true);
  const [boot, setBoot] = useState({ attempt: 0, failed: false });
  const bootTurn = useRef(0);
  const online = useOnline();
  const [needsSignIn, setNeedsSignIn] = useState(false);
  /** Set at once on a sign-out, because a retry already queued can run before `needsSignIn` renders. */
  const signedOutRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const fridgePacksLibRef = useRef<string | null>(null);
  const fridgePacksRequestedRef = useRef<string | null>(null);
  const fridgeAudioPathsRef = useRef<Map<string, string[]>>(new Map());

  const cards = allCards ?? state?.ear_cards;
  const savedSourceIds = useMemo(() => savedSourceIdsOf(cards ?? []), [cards]);
  const packs = useMemo(
    () => (fridgePacks ? markSavedItems(fridgePacks, savedSourceIds) : (openPacks ?? [])),
    [fridgePacks, openPacks, savedSourceIds],
  );
  const packSource: PackSource = fridgePacks ? "fridge" : "open";

  const courseItems = useMemo(() => courseLibraries(fridgeItems), [fridgeItems]);
  const libraryFor = (label: string) => fridgeItems.find((item) => item.label === label) ?? null;
  const feedLibrary = libraryFor(WATCH_FEED_LABEL);

  const requestFridgePacks = useCallback((packsLib: FridgeLibraryItem | null) => {
    const libraryId = packsLib?.library_id ?? null;
    if (fridgePacksRequestedRef.current === libraryId) return;
    fridgePacksRequestedRef.current = libraryId;
    fridgePacksLibRef.current = null;
    fridgeAudioPathsRef.current = new Map();
    setFridgePacks(null);
    if (!packsLib) return;

    void loadFridgePacks(packsLib, new Set()).then(
      (loaded) => {
        if (fridgePacksRequestedRef.current !== packsLib.library_id || loaded.packs.length === 0) return;
        fridgePacksLibRef.current = packsLib.library_id;
        fridgeAudioPathsRef.current = loaded.audioPathsByPack;
        setFridgePacks(loaded.packs);
        warmFridgePackAudio(packsLib.library_id, loaded.packs[0].id, loaded.audioPathsByPack);
      },
      () => {
        if (fridgePacksRequestedRef.current === packsLib.library_id) fridgePacksRequestedRef.current = null;
      },
    );
  }, []);

  const showLibraries = useCallback((libraries: FridgeLibraryItem[]) => {
    setFridgeList((shown) => (JSON.stringify(shown) === JSON.stringify(libraries) ? shown : libraries));
    const catalog = findCatalogLibrary(libraries);
    if (catalog) warmFridgeCatalog(catalog.library_id);
    requestFridgePacks(libraries.find((it) => it.label === "sprout-packs") ?? null);
  }, [requestFridgePacks]);

  const loadLearner = useCallback(async () => {
    const turn = ++learnerTurn.current;
    const next = await sproutApi.state();
    if (turn !== learnerTurn.current) return next;
    setState(next);
    const complete = next.ear_cards.length >= next.stats.total_cards;
    if (!complete) setCardsStatus("loading");
    void (complete ? Promise.resolve(next.ear_cards) : sproutApi.allCards()).then(
      (loaded) => {
        if (turn !== learnerTurn.current) return;
        setAllCards(loaded);
        setCardsStatus("complete");
      },
      () => {
        if (turn === learnerTurn.current) setCardsStatus("failed");
      },
    );
    return next;
  }, []);

  const loadShelf = useCallback(async (withBank: boolean) => {
    shelfOpenedRef.current = true;
    const [packsResult, bankResult] = await Promise.allSettled([
      sproutApi.phrasePacks(),
      withBank ? sproutApi.openBank() : null,
    ]);
    if (packsResult.status === "fulfilled") setOpenPacks(packsResult.value.packs);
    if (bankResult.status === "fulfilled" && bankResult.value) setOpenBank(bankResult.value);
    setShelfFailed(packsResult.status === "rejected" || bankResult.status === "rejected");
  }, []);

  const receiveLibraries = useCallback(async (owner: string | null, listing: Promise<FridgeLibraryItem[]>) => {
    const turn = ++fridgeTurn.current;
    try {
      const libraries = newestPerLabel(await listing);
      if (turn !== fridgeTurn.current) return;
      showLibraries(libraries);
      keepLibraries(owner, libraries);
      setFridge("ready");
    } catch (error) {
      if (turn !== fridgeTurn.current) return;
      setFridge(statusOf(error) === 404 ? "absent" : "failed");
    }
  }, [showLibraries]);

  const refreshState = useCallback(async () => {
    await Promise.all([loadLearner(), shelfOpenedRef.current && loadShelf(openBank === null)]);
  }, [loadLearner, loadShelf, openBank]);

  const handleWarmPack = useCallback((pack: PhrasePack) => {
    const libId = fridgePacksLibRef.current;
    if (!libId) return;
    warmFridgePackAudio(libId, pack.id, fridgeAudioPathsRef.current);
  }, []);

  useEffect(() => {
    if (signedOutRef.current) return;
    const turn = ++bootTurn.current;
    const firstView = tabViews[opened.tab ?? loadPlace()?.tab ?? "journey"].preload().catch(() => undefined);
    const listing = fridgeApi.library();
    listing.catch(() => undefined);
    (async () => {
      try {
        const [learner] = await Promise.all([loadLearner(), firstView]);
        if (signedOutRef.current || turn !== bootTurn.current) return;
        setUserId(learner.user_id);
        setAccountScope(learner.user_id);
        setKeeper(learner.user_id);
        learnerStorage.setLearner(learner.user_id);
        const kept = keptLibraries(learner.user_id);
        if (kept) showLibraries(kept);
        void receiveLibraries(learner.user_id, listing);
        setPrefs(learner.user_prefs);
        setPrefsLoaded(true);
        const saved = opened.tab ? { tab: opened.tab, section: "courses" as const } : loadPlace();
        if (saved) setPlace(saved);
        savePlace(saved ?? { tab: "journey", section: "courses" }, "replace");
        setBoot((current) => ({ ...current, failed: false }));
      } catch {
        if (turn === bootTurn.current) setBoot((current) => ({ ...current, failed: true }));
      } finally {
        if (turn === bootTurn.current) setLoading(false);
      }
    })();
    return () => {
      bootTurn.current += 1;
      fridgeTurn.current += 1;
    };
  }, [loadLearner, showLibraries, receiveLibraries, opened, boot.attempt]);

  const retryFridge = useCallback(() => {
    if (signedOutRef.current) return;
    setFridge("retrying");
    void receiveLibraries(userId, fridgeApi.library());
  }, [receiveLibraries, userId]);

  useEffect(() => {
    if (fridge !== "failed" || needsSignIn) return;
    window.addEventListener("online", retryFridge);
    const delay = BOOT_RETRY_MS[fridgeRetries.current];
    const timer = delay === undefined ? undefined : setTimeout(() => {
      fridgeRetries.current += 1;
      retryFridge();
    }, delay);
    return () => {
      window.removeEventListener("online", retryFridge);
      clearTimeout(timer);
    };
  }, [fridge, needsSignIn, retryFridge]);

  /** Moves decided by practice start on the next day. Nobody is told. */
  const settledDay = useRef("");
  useEffect(() => {
    const today = dayOf(new Date());
    const levels = state?.levels;
    if (loading || !levels || settledDay.current === today) return;
    const due = Object.values(levels).some(({ lines }) => Object.values(lines).some(({ next_day }) => next_day !== null && next_day <= today));
    if (!due) return;
    settledDay.current = today;
    void sproutApi.settleLevels(today).then(({ moved, levels: next }) => {
      setState((prev) => prev && { ...prev, levels: next });
      const eyes = moved.find((move) => move.line === "eyes" && move.lane === state.prefs.primary_lane);
      if (!eyes) return;
      const modeAt = (level: number) => readingModeFor({ level, source: "measured", note: "" }, next[eyes.lane].check?.speaks_other);
      const [before, after] = [modeAt(eyes.from), modeAt(eyes.to)];
      // Someone who chose their own reading setting keeps it.
      if (after && after !== before && prefs.reading_mode === before) void handlePrefsChange({ reading_mode: after });
    }, () => {
      settledDay.current = "";
    });
  }, [loading, state?.levels]);

  const shelfOpen = !loading && place.tab === "library" && (place.section === "practice" || place.section === "corpus");
  useEffect(() => {
    if (shelfOpen && !shelfOpenedRef.current) void loadShelf(true);
  }, [shelfOpen, loadShelf]);

  const retryBoot = useCallback(() => {
    if (!signedOutRef.current) setBoot(({ attempt }) => ({ attempt: attempt + 1, failed: true }));
  }, []);

  useEffect(() => {
    if (!boot.failed || needsSignIn) return;
    window.addEventListener("online", retryBoot);
    return () => window.removeEventListener("online", retryBoot);
  }, [boot.failed, needsSignIn, retryBoot]);

  useEffect(() => {
    const signedOut = () => {
      signedOutRef.current = true;
      bootTurn.current += 1;
      learnerTurn.current += 1;
      fridgeTurn.current += 1;
      forgetKept();
      learnerStorage.setLearner(null);
      setNeedsSignIn(true);
    };
    window.addEventListener(SIGNED_OUT_EVENT, signedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, signedOut);
  }, []);

  /** Opens once for a new learner. It then stays until they close it, because saving the result marks it completed. */
  if (onboarding === "auto" && prefsLoaded) setOnboarding(prefs.onboarding_completed ? "closed" : "open");
  const sheetOpen = shadow !== null || displayOpen || onboarding === "open";
  const canReload = useRef(false);
  canReload.current = place.tab === "journey" && !sheetOpen && !loading;
  useEffect(() => watchNativeUpdates(nativeBridge, () => canReload.current), []);
  useEffect(() => {
    const moved = (event: PopStateEvent) => {
      const next = placeOf(event.state);
      if (!next) return;
      setShadow(null);
      setDisplayOpen(false);
      if (sheetOpen) {
        setOnboarding("closed");
        savePlace(place);
        return;
      }
      setPlace(next);
      setClipFocus(null);
      setCourseTarget(null);
      setShowId(null);
      savePlace(next, "replace");
    };
    window.addEventListener("popstate", moved);
    return () => window.removeEventListener("popstate", moved);
  }, [place, sheetOpen]);

  const lane: Lane = state?.prefs.primary_lane ?? DEFAULT_LANGUAGE;
  const studioOpen = place.tab === "library" && place.section === "courses";
  const completedLessons = state?.completed_lessons;
  useEffect(() => {
    if (loading || !completedLessons || studioOpen) return;
    const controller = new AbortController();
    void loadCourses().then(
      ({ prefetchSavedProgress }) =>
        controller.signal.aborted
          ? undefined
          : prefetchSavedProgress(courseItems, userId, lane, completedLessons, controller.signal),
      () => undefined,
    );
    return () => controller.abort();
  }, [loading, completedLessons, studioOpen, courseItems, userId, lane]);

  useEffect(() => {
    if (loading || !userId) return;
    const timer = setTimeout(() => {
      for (const load of [loadCourses, ...warmViews.map(({ preload }) => preload)]) load().catch(() => undefined);
    }, WARM_CHUNKS_MS);
    return () => clearTimeout(timer);
  }, [loading, userId]);

  function go(next: Partial<Place>, target: { clip?: ClipFocus; course?: CourseTarget; show?: string } = {}) {
    const nextPlace = { ...place, ...next };
    setPlace(nextPlace);
    setClipFocus(target.clip ?? null);
    setCourseTarget(target.course ? { ...target.course } : null);
    setShowId(target.show ?? null);
    savePlace(nextPlace);
    window.scrollTo?.({ top: 0 });
  }

  const bridgeVisible = state?.prefs.bridge_visible ?? true;
  const laneLevels = state?.levels?.[lane] ?? null;

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 2800);
  }

  async function handlePrefsChange(patch: UserPrefsPatch) {
    setPrefs((current) => ({ ...current, ...patch, display_opts: { ...current.display_opts, ...patch.display_opts } }));
    try {
      await userPrefsApi.update(patch);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save your settings");
      await userPrefsApi.get().then(setPrefs, () => undefined);
    }
  }

  async function handleLaneSwitch(nextLane: Lane) {
    if (!state || state.prefs.primary_lane === nextLane) return;
    const before = state.prefs.primary_lane;
    const show = (primary_lane: Lane) =>
      setState((prev) => (prev ? { ...prev, prefs: { ...prev.prefs, primary_lane } } : prev));
    show(nextLane);
    try {
      const nextPrefs = await sproutApi.updatePrefs({ primary_lane: nextLane });
      setState((prev) => (prev ? { ...prev, prefs: nextPrefs } : prev));
    } catch (err) {
      show(before);
      setError(err instanceof Error ? err.message : "Could not update lane");
    }
  }

  function handleBitePlayed(bite: RecentBite) {
    setState((prev) => prev && { ...prev, recent_bites: [bite, ...(prev.recent_bites ?? []).filter(({ id }) => id !== bite.id)] });
  }

  async function handleBridgeToggle(checked: boolean) {
    try {
      const nextPrefs = await sproutApi.updatePrefs({ bridge_visible: checked });
      setState((prev) => (prev ? { ...prev, prefs: nextPrefs } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update bridge toggle");
    }
  }

  async function handleImportPack(packId: string, itemId?: string) {
    if (openPacks?.some((pack) => pack.id === packId)) {
      const res = await sproutApi.importPack(packId, itemId);
      await refreshState();
      flash(
        res.inserted > 0
          ? `Added ${res.inserted} phrase${res.inserted === 1 ? "" : "s"} to Ear Review.`
          : "Already queued in Ear Review.",
      );
      return;
    }
    const pack = packs.find((p) => p.id === packId);
    if (!pack) return;
    const targets = itemId ? pack.items.filter((it) => it.id === itemId) : pack.items;
    let added = 0;
    for (const item of targets) {
      if (item.in_review) continue;
      await sproutApi.createCard({
        source_kind: "phrase-pack",
        source_id: item.id,
        pack_id: pack.id,
        canto_trad: item.canto_trad,
        canto_jyutping: item.canto_jyutping,
        mando_trad: item.mando_trad,
        mando_pinyin: item.mando_pinyin,
        english: item.english,
        bridge_note: item.note ?? "",
      });
      added += 1;
    }
    await refreshState();
    flash(
      added > 0
        ? `Added ${added} phrase${added === 1 ? "" : "s"} to Ear Review.`
        : "Already queued in Ear Review.",
    );
  }

  async function handleDeleteCard(cardId: string) {
    await sproutApi.deleteCard(cardId);
    await refreshState();
    flash("Removed from Ear Review.");
  }

  async function handleCreateCard(card: Parameters<typeof sproutApi.createCard>[0]) {
    await sproutApi.createCard(card);
    await refreshState();
    flash("Added custom phrase to Ear Review.");
  }

  function showLevels(changed: CheckInput["lane"], levels: LaneLevels) {
    setState((prev) => prev && { ...prev, levels: { ...prev.levels, [changed]: levels } });
  }

  async function handleSaveCheck(input: CheckInput) {
    const levels = await sproutApi.saveCheck(input);
    showLevels(input.lane, levels);
    return levels;
  }

  async function reportLevel({ line, kind, item, hit }: LevelReport) {
    if (!laneLevels) return;
    const from = laneLevels.lines[line].level;
    await sproutApi.levelEvent({ lane, line, kind, from, item, hit, day: dayOf(new Date()) }).then((levels) => showLevels(lane, levels), () => undefined);
  }

  async function handleToggleLessonDone(lessonId: string, courseId: string, completed: boolean) {
    const res = await sproutApi.setCourseProgress(lessonId, courseId, completed).catch((error: unknown) => {
      flash("That lesson did not save. Try again in a moment.");
      throw error;
    });
    setState((prev) =>
      prev
        ? {
            ...prev,
            completed_lessons: res.completed_lessons,
            stats: { ...prev.stats, completed_lessons: res.completed_lessons.length },
          }
        : prev,
    );
  }

  if (needsSignIn) {
    return (
      <Surface name="paper" className="sp-auth-page" data-lane={DEFAULT_LANGUAGE}>
        <main className="sp-auth-card" aria-label="Sign in to Sprout">
          <div className="sp-auth-scene">
            <Scene lane={DEFAULT_LANGUAGE} />
            <div className="sp-auth-buddy">
              <Bubble lane={DEFAULT_LANGUAGE} saying={greeting(DEFAULT_LANGUAGE)} />
              <Critter id="red-panda" mood="wave" />
            </div>
          </div>
          <h1>
            <img src="/sprout.svg" alt="" width={44} height={44} />
            Sprout
          </h1>
          <p className="sp-auth-lead">
            Speak Hong Kong Cantonese and Taiwan Mandarin a few minutes a day, with clips, courses and a road that remembers where you stopped.
          </p>

          <a className="sp-auth-cta" href="/_commons/login">Sign in with Cozy Commons</a>
          <a className="sp-auth-back" href="https://cozycommons.dev">
            <ArrowLeft size={15} aria-hidden="true" />
            Back to Cozy Commons
          </a>
        </main>
      </Surface>
    );
  }

  const surface = place.tab === "watch" && state ? "theater" : "paper";
  const waiting = <p className="sf-loading" role="status">Loading Sprout</p>;
  const fridgeTroubled = fridge === "failed" || fridge === "retrying";
  const fridgeSettled = fridgeList !== null || fridge !== "loading";
  const openPractice = () => go({ tab: "library", section: "practice" });
  const openOnboarding = () => setOnboarding("open");
  const onboardingOpen = onboarding === "open";
  const shell: ShellProps = {
    lane,
    userId,
    prefs,
    onPrefsChange: handlePrefsChange,
    onOpenClip: (clip) => go({ tab: "watch" }, { clip }),
    onOpenCourseLesson: (course) => go({ tab: "library", section: "courses" }, { course }),
    onShadow: setShadow,
    onStateChanged: refreshState,
  };

  return (
    <LevelsProvider value={levelsNow(laneLevels, reportLevel)}>
    <Surface name={surface} className="sf-app" data-lane={lane}
      data-screening={place.tab === "library" && place.section === "movies" ? "" : undefined}>
      <header className="sf-top">
        <a className="sf-icon-btn" href="https://cozycommons.dev" aria-label="Back to Cozy Commons">
          <ArrowLeft size={20} aria-hidden="true" />
        </a>
        <span className="sf-brand">
          <img src="/sprout.svg" alt="" width={34} height={34} />
          <span>Sprout</span>
        </span>
        {state && (
          <>
            <SegmentedControl
              className="sf-seg sf-lanes"
              aria-label="Language"
              value={lane}
              onValueChange={(value) => {
                const next = starterLanguages.find((id) => id === value);
                if (next) void handleLaneSwitch(next);
              }}
            >
              {starterLanguages.map((id) => <SegmentedControlItem key={id} value={id}>{labelOf(id)}</SegmentedControlItem>)}
            </SegmentedControl>
            <Button className="sf-icon-btn" aria-label="Settings" onClick={() => setDisplayOpen(true)}>
              <Settings2 size={22} aria-hidden="true" />
            </Button>
          </>
        )}
      </header>

      {error && (
        <div className="sf-error" role="alert">
          <span>{error}</span>
          <Button className="sf-icon-btn" aria-label="Dismiss" onClick={() => setError(null)}>
            <X size={18} aria-hidden="true" />
          </Button>
        </div>
      )}
      {toast && <div className="sf-toast" role="status">{toast}</div>}
      {loading && waiting}

      {!online && state && <p className="sf-offline" role="status">You are offline. New progress will not save until you are back.</p>}
      {state && !boot.failed && fridgeTroubled && (
        <p className="sf-offline" role="status">
          {fridge === "retrying"
            ? "Trying your Fridge again."
            : `Your Fridge is not answering. ${fridgeList ? "Showing the list saved on this device." : "Courses and clips will be back when it does."}`}{" "}
          {fridge === "failed" && <Button onClick={retryFridge}>Try again</Button>}
        </p>
      )}
      {boot.failed && <Unavailable attempt={boot.attempt} online={online} onRetry={retryBoot} />}

      {state && !loading && !boot.failed && (
        <Tabs
          value={place.tab}
          onValueChange={(value) => {
            const tab = tabKeys.find((key) => key === value);
            if (tab) go({ tab });
          }}
        >
          <div className="sf-rail">
          <TabsList className="sf-nav" aria-label="Sprout sections">
            {tabKeys.map((key) => {
              const { name, Icon } = tabNames[key];
              return (
                <TabsTab key={key} value={key}>
                  <Icon size={20} aria-hidden="true" />
                  <span>{name}</span>
                  {key === "words" && state.stats.due_cards > 0 && (
                    <span className="sf-badge" aria-label={`${state.stats.due_cards} due`}>{state.stats.due_cards}</span>
                  )}
                </TabsTab>
              );
            })}
          </TabsList>
          <nav className="sf-shelves" aria-label="Library">
            {librarySections.map((section) => (
              <Button
                key={section}
                aria-current={place.tab === "library" && place.section === section ? "page" : undefined}
                onClick={() => go({ tab: "library", section })}
              >
                {sectionNames[section]}
              </Button>
            ))}
          </nav>
          </div>

          <main className="sf-main">
            <LazyBoundary>
              <TabsPanel value="watch" keepMounted={watchOpenedRef.current}>
                {fridgeSettled ? <WatchView
                  {...shell}
                  active={place.tab === "watch"}
                  feedLibrary={feedLibrary}
                  focus={clipFocus}
                  onOpenDisplay={() => setDisplayOpen(true)}
                  onOpenCourses={() => go({ tab: "library", section: "courses" })}
                /> : waiting}
              </TabsPanel>
              <TabsPanel value="journey">
                <JourneyView
                  {...shell}
                  startNow={startNow}
                  onStarted={() => setStartNow(false)}
                  feedLibrary={fridgeList ? feedLibrary : undefined}
                  fridgeFailed={fridgeTroubled || fridge === "absent"}
                  fridgeLive={fridge === "ready"}
                  courseItems={fridgeSettled ? courseItems : null}
                  screening={libraryFor(SCREENING_LABEL)}
                  completedLessons={state.completed_lessons ?? []}
                  cards={allCards}
                  reviews={state.stats.total_reviews}
                  recentBites={state.recent_bites ?? noBites}
                  onBitePlayed={handleBitePlayed}
                  onOpenCourse={(courseId) => go({ tab: "library", section: "courses" }, { course: { courseId } })}
                  onOpenLibrary={(section) => go({ tab: "library", section })}
                  onOpenShow={(id) => go({ tab: "library", section: "movies" }, { show: id })}
                  onOpenWatch={() => go({ tab: "watch" })}
                  joinToken={joinToken}
                  onJoinHandled={() => {
                    forgetJoin();
                    setJoinToken(null);
                  }}
                  onOpenOnboarding={openOnboarding}
                  onOpenGraph={(nodeId) => {
                    setGraphNode(nodeId);
                    setWordsView("graph");
                    go({ tab: "words" });
                  }}
                />
              </TabsPanel>
              <TabsPanel value="words">
                <Tabs value={wordsView} onValueChange={(value) => {
                    setWordsView(value ?? "words");
                    setGraphNode(null);
                  }}
                >
                  <TabsList className="sf-sections" aria-label="Words views">
                    <TabsTab value="words">Words</TabsTab>
                    <TabsTab value="graph">Graph</TabsTab>
                  </TabsList>
                  <TabsPanel value="words">
                    <WordsView
                      {...shell}
                      bridgeVisible={bridgeVisible}
                      cards={cards ?? noCards}
                      cardsStatus={cardsStatus}
                      onRetryCards={() => void refreshState().catch(() => undefined)}
                      feedLibrary={feedLibrary}
                      onDeleteCard={handleDeleteCard}
                      onCreateCard={handleCreateCard}
                      onOpenPractice={openPractice}
                      onOpenOnboarding={openOnboarding}
                    />
                  </TabsPanel>
                  <TabsPanel value="graph">
                    <GraphView {...shell} feedLibrary={feedLibrary} target={graphNode} />
                  </TabsPanel>
                </Tabs>
              </TabsPanel>
              <TabsPanel value="library">
                {shelfFailed && shelfOpen && (
                  <p className="sf-offline" role="status">
                    Some of this page did not load.{" "}
                    <Button onClick={() => void loadShelf(openBank === null)}>Try again</Button>
                  </p>
                )}
                {fridgeSettled ? <LibraryHub
                  section={place.section}
                  onSectionChange={(section) => go({ section })}
                  state={state}
                  userId={userId}
                  openBank={openBank}
                  courseItems={courseItems}
                  curriculum={libraryFor(CURRICULUM_LABEL)}
                  screening={libraryFor(SCREENING_LABEL)}
                  corpusLibrary={libraryFor("sprout-corpus")}
                  courseTarget={courseTarget}
                  showId={showId}
                  onShadow={setShadow}
                  practice={openPacks || fridgePacks || shelfFailed ? (
                    <PracticeSection
                      lane={lane}
                      bridgeVisible={bridgeVisible}
                      packs={packs}
                      packSourceLabel={packSourceLabels[packSource]}
                      minimalPairs={openBank?.minimal_pairs[lane] ?? []}
                      onBridgeChange={handleBridgeToggle}
                      onOpenOnboarding={openOnboarding}
                      onImportPack={handleImportPack}
                      onWarmPack={handleWarmPack}
                    />
                  ) : waiting}
                  onToggleLessonDone={handleToggleLessonDone}
                  onOpenWords={() => go({ tab: "words" })}
                  onRefreshState={refreshState}
                /> : waiting}
                {place.section === "corpus" && (
                  <footer className="sf-credits">
                    Open corpus data: {openBank?.license ?? "CC-BY 2.0 (Tatoeba) + CC-BY 4.0 (HKCanCor) + Taiwan MOE TBCL"}
                  </footer>
                )}
              </TabsPanel>
            </LazyBoundary>
          </main>
        </Tabs>
      )}

      {sheetsOpenedRef.current.display && (
        <LazyBoundary fallback={null}>
          <DisplaySheet
            open={displayOpen}
            surface={surface}
            lane={lane}
            opts={prefs.display_opts}
            readingMode={prefs.reading_mode}
            onOpenChange={setDisplayOpen}
            onOptsChange={(display_opts) => void handlePrefsChange({ display_opts })}
            onReadingModeChange={(reading_mode) => void handlePrefsChange({ reading_mode })}
            avatar={companionOf(prefs)}
            onAvatarChange={(avatar_id) => void handlePrefsChange({ avatar_id })}
            onCheckLevel={() => {
              setDisplayOpen(false);
              openOnboarding();
            }}
          />
        </LazyBoundary>
      )}
      {sheetsOpenedRef.current.shadow && (
        <LazyBoundary fallback={null}>
          <ShadowSheet
            request={shadow}
            surface={surface}
            prefs={prefs}
            onPrefsChange={handlePrefsChange}
            onOpenCourseLesson={(lesson) => {
              setShadow(null);
              shell.onOpenCourseLesson(lesson);
            }}
            onClose={() => setShadow(null)}
          />
        </LazyBoundary>
      )}
      {onboardingOpen && (
        <LazyBoundary fallback={null}>
          <OnboardingModal
            open
            lane={lane}
            prefs={prefs}
            onPrefsChange={handlePrefsChange}
            onLaneChange={handleLaneSwitch}
            onSaveCheck={handleSaveCheck}
            onClose={() => setOnboarding("closed")}
            onStart={() => {
              go({ tab: "journey" });
              setStartNow(true);
            }}
          />
        </LazyBoundary>
      )}
    </Surface>
    </LevelsProvider>
  );
}
