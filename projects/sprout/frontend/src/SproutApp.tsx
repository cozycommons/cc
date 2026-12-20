import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { ArrowLeft } from "lucide-react";
import { hydrateReleasePacks } from "../../src/release";
import {
  fridgeApi,
  setAccountScope,
  sproutApi,
  type FridgeLibraryItem,
  type Lane,
  type OpenBank,
  type PhrasePack,
  type SproutState,
} from "./api";
import { ScreeningLibrary, screeningLabel } from "./components/ScreeningLibrary";
import { CorpusView } from "./components/CorpusView";
import { prefetchSavedProgress } from "./components/FridgeCourseStudio";
import { LevelSetDialog } from "./components/LevelSetDialog";
import { CoursesView, LibraryView, RoadmapView } from "./components/ReferenceViews";
import { ReviewView } from "./components/ReviewView";
import { SpeakView } from "./components/SpeakView";
import { ToneMirrorView } from "./components/ToneMirrorView";
import { loadFridgePacks, warmFridgeCatalog, warmFridgePackAudio } from "./fridgeData";
import { findCatalogLibrary } from "./roadmapModel";

type TabKey = "speak" | "review" | "tone" | "corpus" | "roadmap" | "courses" | "library";
type PackSource = "open" | "release" | "fridge";
type FallbackPacks = { packs: PhrasePack[]; source: Exclude<PackSource, "fridge">; releaseId: string | null };

function savedSourceIdsOf(state: SproutState | null): ReadonlySet<string> {
  return new Set((state?.ear_cards ?? []).map((card) => card.source_id).filter((id): id is string => typeof id === "string" && id.length > 0));
}

function markSavedItems(packs: PhrasePack[], savedSourceIds: ReadonlySet<string>): PhrasePack[] {
  return packs.map((pack) => {
    const items = pack.items.map((item) => ({ ...item, in_review: savedSourceIds.has(item.id) }));
    return { ...pack, items, saved_count: items.filter((item) => item.in_review).length };
  });
}

export default function SproutApp() {
  const [state, setState] = useState<SproutState | null>(null);
  const [fallbackPacks, setFallbackPacks] = useState<FallbackPacks>({ packs: [], source: "open", releaseId: null });
  const [fridgePacks, setFridgePacks] = useState<PhrasePack[] | null>(null);
  const [openPackIds, setOpenPackIds] = useState<ReadonlySet<string>>(new Set());
  const [fridgeItems, setFridgeItems] = useState<FridgeLibraryItem[]>([]);
  const [openBank, setOpenBank] = useState<OpenBank | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>("speak");
  const [loading, setLoading] = useState(true);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [tonePhrase, setTonePhrase] = useState<{
    hanzi: string;
    reading: string;
    units: [string, string][];
  } | null>(null);
  const fridgePacksLibRef = useRef<string | null>(null);
  const fridgePacksRequestedRef = useRef<string | null>(null);
  const fridgeAudioPathsRef = useRef<Map<string, string[]>>(new Map());

  const savedSourceIds = useMemo(() => savedSourceIdsOf(state), [state]);
  const packs = useMemo(
    () => (fridgePacks ? markSavedItems(fridgePacks, savedSourceIds) : fallbackPacks.packs),
    [fridgePacks, fallbackPacks, savedSourceIds],
  );
  const packSource: PackSource = fridgePacks ? "fridge" : fallbackPacks.source;
  const activeReleaseId = fridgePacks ? null : fallbackPacks.releaseId;

  const screening = fridgeItems.find((item) => item.label === screeningLabel);
  const fridgeCourseItems = useMemo(
    () => fridgeItems.filter((it) => it.label !== screeningLabel && it.label !== "sprout-packs" && it.label !== "sprout-corpus"),
    [fridgeItems],
  );
  const fridgeCorpusLib = useMemo(
    () => fridgeItems.find((it) => it.label === "sprout-corpus") ?? null,
    [fridgeItems],
  );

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

  const loadAll = useCallback(async () => {
    const [st, pk, bank, rel, fridgeList] = await Promise.all([
      sproutApi.state(),
      sproutApi.phrasePacks(),
      sproutApi.openBank(),
      sproutApi.release("live").catch(() => null),
      fridgeApi.library(),
    ]);
    setState(st);
    setOpenBank(bank);
    setFridgeItems(fridgeList);
    setOpenPackIds(new Set(pk.packs.map((p) => p.id)));

    const fridgeCatalogLib = findCatalogLibrary(fridgeList);
    if (fridgeCatalogLib) {
      warmFridgeCatalog(fridgeCatalogLib.library_id);
    }

    const published = rel ? hydrateReleasePacks(rel.manifest, savedSourceIdsOf(st)) : [];
    setFallbackPacks(
      published.length > 0
        ? { packs: published, source: "release", releaseId: rel?.release ?? null }
        : { packs: pk.packs, source: "open", releaseId: null },
    );
    requestFridgePacks(fridgeList.find((it) => it.label === "sprout-packs") ?? null);
  }, [requestFridgePacks]);

  const handleWarmPack = useCallback((pack: PhrasePack) => {
    const libId = fridgePacksLibRef.current;
    if (!libId) return;
    warmFridgePackAudio(libId, pack.id, fridgeAudioPathsRef.current);
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const health = await sproutApi.health();
        if (!active) return;
        setUserId(health.user_id);
        setAccountScope(health.user_id);
        if (health.user_id) {
          const savedTab = window.localStorage.getItem(`sprout:${health.user_id}:tab`) as TabKey | null;
          if (savedTab && ["speak", "review", "tone", "corpus", "roadmap", "courses", "library"].includes(savedTab)) {
            setTab(savedTab);
          }
        }
        await loadAll();
      } catch (err) {
        if (!active) return;
        const status = err && typeof err === "object" && "status" in err ? Number(err.status) : 0;
        if (status === 401) {
          setNeedsSignIn(true);
        } else {
          setError(err instanceof Error ? err.message : "Could not load Sprout");
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [loadAll]);

  const studioOpen = tab === "roadmap" || tab === "courses";
  const completedLessons = state?.completed_lessons;
  useEffect(() => {
    if (loading || !completedLessons || studioOpen) return;
    const controller = new AbortController();
    void prefetchSavedProgress(fridgeCourseItems, userId, completedLessons, controller.signal);
    return () => controller.abort();
  }, [loading, completedLessons, studioOpen, fridgeCourseItems, userId]);

  function handleTabChange(next: string | null) {
    if (!next) return;
    const nextTab = next as TabKey;
    setTab(nextTab);
    if (userId) {
      try {
        window.localStorage.setItem(`sprout:${userId}:tab`, nextTab);
      } catch {
        // Ignore storage quota errors.
      }
    }
  }

  const lane: Lane = state?.prefs.primary_lane ?? "cantonese";
  const bridgeVisible = state?.prefs.bridge_visible ?? true;

  const defaultTonePhrase = useMemo(() => {
    const first = packs[0]?.items[0];
    if (!first) {
      return {
        hanzi: lane === "cantonese" ? "你講乜嘢呀？" : "你說什麼？",
        reading: lane === "cantonese" ? "nei5 gong2 mat1 je5 aa3" : "nǐ shuō shén me",
        units: (lane === "cantonese"
          ? [["你", "nei5"], ["講", "gong2"], ["乜", "mat1"], ["嘢", "je5"], ["呀", "aa3"]]
          : [["你", "nǐ"], ["說", "shuō"], ["什", "shén"], ["麼", "me"]]) as [string, string][],
      };
    }
    return lane === "cantonese"
      ? { hanzi: first.canto_trad, reading: first.canto_jyutping, units: first.canto_units }
      : { hanzi: first.mando_trad, reading: first.mando_pinyin, units: first.mando_units };
  }, [packs, lane]);

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 2800);
  }

  async function handleLaneSwitch(nextLane: Lane) {
    if (!state || state.prefs.primary_lane === nextLane) return;
    try {
      const prefs = await sproutApi.updatePrefs({ primary_lane: nextLane });
      setState((prev) => (prev ? { ...prev, prefs } : prev));
      setTonePhrase(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update lane");
    }
  }

  async function handleBridgeToggle(checked: boolean) {
    try {
      const prefs = await sproutApi.updatePrefs({ bridge_visible: checked });
      setState((prev) => (prev ? { ...prev, prefs } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update bridge toggle");
    }
  }

  async function handleImportPack(packId: string, itemId?: string) {
    if (openPackIds.has(packId)) {
      const res = await sproutApi.importPack(packId, itemId);
      await loadAll();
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
        canto_trad: item.canto_trad,
        canto_jyutping: item.canto_jyutping,
        mando_trad: item.mando_trad,
        mando_pinyin: item.mando_pinyin,
        english: item.english,
        bridge_note: item.note ?? "",
      });
      added += 1;
    }
    await loadAll();
    flash(
      added > 0
        ? `Added ${added} phrase${added === 1 ? "" : "s"} to Ear Review.`
        : "Already queued in Ear Review.",
    );
  }

  async function handleReview(cardId: string, rating: 1 | 2 | 3 | 4) {
    const res = await sproutApi.review(cardId, rating);
    await loadAll();
    flash(`Next review in ${res.interval_days}d.`);
  }

  async function handleDeleteCard(cardId: string) {
    await sproutApi.deleteCard(cardId);
    await loadAll();
    flash("Removed from Ear Review.");
  }

  async function handleCreateCard(card: Parameters<typeof sproutApi.createCard>[0]) {
    await sproutApi.createCard(card);
    await loadAll();
    flash("Added custom phrase to Ear Review.");
  }

  async function handleSaveLevelSet(input: Parameters<typeof sproutApi.saveLevelSet>[0]) {
    await sproutApi.saveLevelSet(input);
    await loadAll();
    flash("Saved 4-axis level calibration.");
  }

  async function handleToggleLessonDone(lessonId: string, courseId: string, completed: boolean) {
    const res = await sproutApi.setCourseProgress(lessonId, courseId, completed);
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
      <div className="sp-page sp-auth-page">
        <main className="sp-auth-shell" aria-label="Sign in to Sprout">
          <section className="sp-auth-card">
            <div className="sp-auth-brand">
              <img
                src="/sprout.svg"
                alt=""
                width={56}
                height={56}
                className="sp-auth-logo"
              />
              <div>
                <div className="sp-auth-title-row">
                  <h1>Sprout</h1>
                  <span className="sp-auth-badge">Canto → Mando</span>
                </div>
                <p className="sp-auth-sub">Hong Kong Cantonese &amp; Taiwan Mandarin studio</p>
              </div>
            </div>

            <p className="sp-auth-lead">
              Sign in with your Cozy Commons account to open your course roadmap, ear-first phrase packs, tone mirror, and private Fridge library.
            </p>

            <ul className="sp-auth-features">
              <li>
                <strong>Course Roadmap &amp; Step Path</strong>
                <span>Visual stops, progress rings, and on-demand video &amp; PDFs</span>
              </li>
              <li>
                <strong>Ear-first Speak &amp; Tone Mirror</strong>
                <span>HK Cantonese ↔ Taiwan Mandarin bridges with pitch contour feedback</span>
              </li>
              <li>
                <strong>Private Cozy Fridge Sync</strong>
                <span>Private review queue and saved phrases synced to your account</span>
              </li>
            </ul>

            <a className="sp-auth-cta" href="/_commons/login">
              <span>Sign in with Cozy Commons</span>
              <span aria-hidden="true">→</span>
            </a>

            <div className="sp-auth-foot">
              <a className="sp-back" href="https://cozycommons.dev">
                <ArrowLeft size={15} aria-hidden="true" />
                Back to Cozy Commons
              </a>
            </div>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="sp-page">
      <div className="sp-shell">
        <header className="sp-top">
          <a className="sp-back" href="https://cozycommons.dev">
            <ArrowLeft size={16} aria-hidden="true" />
            Cozy Commons
          </a>
          {state && (
            <div className="sp-row">
              {packSource === "fridge" ? (
                <span className="sp-pill sp-pill--ok">
                  Fridge · {packs.length} packs
                </span>
              ) : activeReleaseId ? (
                <span className="sp-pill sp-pill--ok">
                  Release {activeReleaseId.slice(0, 8)}
                </span>
              ) : null}
              {fridgeCourseItems.length > 0 && (
                <span className="sp-pill sp-pill--ok">
                  Fridge · {fridgeCourseItems.length} {fridgeCourseItems.length === 1 ? "course" : "courses"}
                </span>
              )}
              <span className="sp-pill">
                {state.stats.due_cards} due · {state.stats.personal_corpus_count} saved
              </span>
            </div>
          )}
        </header>

        <section className="sp-hero">
          <div>
            <h1>Sprout</h1>
            <p className="sp-subtitle">
              Hong Kong Cantonese and Taiwan Mandarin listening packs, tone feedback, and saved phrases.
            </p>
          </div>

          {state && (
            <div className="sp-controls">
              <div className="sp-seg" role="group" aria-label="Active language lane">
                <Button
                  data-active={lane === "cantonese"}
                  aria-pressed={lane === "cantonese"}
                  onClick={() => handleLaneSwitch("cantonese")}
                >
                  HK Cantonese
                </Button>
                <Button
                  data-active={lane === "mandarin"}
                  aria-pressed={lane === "mandarin"}
                  onClick={() => handleLaneSwitch("mandarin")}
                >
                  Taiwan Mandarin
                </Button>
              </div>

              <label className="sp-switch-label">
                HK ↔ TW Bridge
                <Switch
                  className="sp-switch"
                  checked={bridgeVisible}
                  onCheckedChange={handleBridgeToggle}
                >
                  <SwitchThumb className="sp-switch-thumb" />
                </Switch>
              </label>

              <LevelSetDialog
                lane={lane}
                current={state.level_profiles[lane] ?? null}
                onSave={handleSaveLevelSet}
              />
            </div>
          )}
        </section>

        {error && (
          <div className="sp-alert" role="alert">
            {error}
          </div>
        )}
        {toast && (
          <div className="sp-banner" role="status">
            {toast}
          </div>
        )}

        {loading ? (
          <section className="sp-card">
            <p className="sp-muted" style={{ margin: 0 }}>
              Loading Sprout studio...
            </p>
          </section>
        ) : state ? (
          <main>
            <Tabs className="sp-workspace" value={tab} onValueChange={handleTabChange}>
              <TabsList className="sp-tabs-list" aria-label="Sprout sections">
                <TabsTab className="sp-tab" value="speak">
                  Speak
                </TabsTab>
                <TabsTab className="sp-tab" value="review">
                  Review <span className="sp-tab-badge">{state.stats.due_cards}</span>
                </TabsTab>
                <TabsTab className="sp-tab" value="tone">
                  Tone Mirror
                </TabsTab>
                <TabsTab className="sp-tab" value="corpus">
                  Corpus &amp; Brief
                </TabsTab>
                <TabsTab className="sp-tab" value="roadmap">
                  Roadmap{" "}
                  <span className="sp-tab-badge">
                    {findCatalogLibrary(fridgeCourseItems) ? "Live" : "Soon"}
                  </span>
                </TabsTab>
                <TabsTab className="sp-tab" value="courses">
                  Courses{" "}
                  <span className="sp-tab-badge">
                    {fridgeCourseItems.length > 0 ? fridgeCourseItems.length : "Soon"}
                  </span>
                </TabsTab>
                <TabsTab className="sp-tab" value="library">
                  Library <span className="sp-tab-badge">{screening ? "Movies & TV" : "Soon"}</span>
                </TabsTab>
              </TabsList>

              <div className="sp-tabs-body">
                <TabsPanel value="speak">
                  <SpeakView
                    lane={lane}
                    bridgeVisible={bridgeVisible}
                    packs={packs}
                    packSourceLabel={
                      packSource === "fridge"
                        ? "FRIDGE PHRASE PACKS"
                        : packSource === "release"
                          ? "PUBLISHED PHRASE PACKS"
                          : "OPEN CC-BY PHRASE PACKS"
                    }
                    minimalPairs={openBank?.minimal_pairs[lane] ?? []}
                    onImportPack={handleImportPack}
                    onSelectTonePhrase={(hanzi, reading, units) => {
                      setTonePhrase({ hanzi, reading, units });
                      handleTabChange("tone");
                    }}
                    onWarmPack={handleWarmPack}
                  />
                </TabsPanel>

                <TabsPanel value="review">
                  <ReviewView
                    lane={lane}
                    bridgeVisible={bridgeVisible}
                    cards={state.ear_cards}
                    onReview={handleReview}
                    onDeleteCard={handleDeleteCard}
                    onCreateCard={handleCreateCard}
                    onJumpSpeak={() => handleTabChange("speak")}
                  />
                </TabsPanel>

                <TabsPanel value="tone">
                  <ToneMirrorView lane={lane} phrase={tonePhrase ?? defaultTonePhrase} />
                </TabsPanel>

                <TabsPanel value="corpus">
                  <CorpusView
                    lane={lane}
                    tutorSessions={state.tutor_sessions}
                    learnShelf={openBank?.learn_shelf ?? []}
                    fridgeCorpusLib={fridgeCorpusLib}
                    onRefreshState={loadAll}
                  />
                </TabsPanel>

                <TabsPanel value="roadmap">
                  <RoadmapView
                    fridgeCourses={fridgeCourseItems}
                    userId={userId}
                    completedLessons={state.completed_lessons}
                    onToggleLessonDone={handleToggleLessonDone}
                    onJumpSpeak={() => handleTabChange("speak")}
                    onJumpReview={() => handleTabChange("review")}
                  />
                </TabsPanel>

                <TabsPanel value="courses">
                  <CoursesView
                    fridgeCourses={fridgeCourseItems}
                    userId={userId}
                    completedLessons={state.completed_lessons}
                    onToggleLessonDone={handleToggleLessonDone}
                    onJumpSpeak={() => handleTabChange("speak")}
                    onJumpReview={() => handleTabChange("review")}
                  />
                </TabsPanel>

                <TabsPanel value="library">
                  {screening && tab === "library" && (
                    <ScreeningLibrary key={screening.library_id} libraryId={screening.library_id} />
                  )}
                  <LibraryView onJumpCorpus={() => handleTabChange("corpus")} />
                </TabsPanel>
              </div>
            </Tabs>
          </main>
        ) : null}

        <footer className="sp-provenance">
          Open corpus data: {openBank?.license ?? "CC-BY 2.0 (Tatoeba) + CC-BY 4.0 (HKCanCor) + Taiwan MOE TBCL"}. No paid courses or scraped dictionaries are bundled.
        </footer>
      </div>
    </div>
  );
}
