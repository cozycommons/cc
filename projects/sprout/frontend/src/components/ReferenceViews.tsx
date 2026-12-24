import React, { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { BookOpen, Compass, Film, Sparkles } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem } from "../api";
import { FridgeCourses } from "./FridgeCourses";
import { FridgeCourseStudio } from "./FridgeCourseStudio";
import { findCatalogLibrary } from "../roadmapModel";

const CATALOG_PACK_RE =
  /^(sprout-catalog(?:-v\d+)?|sprout-pdfs|sprout-extra-videos|sprout-packs|sprout-corpus|sprout-canto-mando-|sprout-cantonese-)/;
const DATA_ONLY_LIB_RE = /^(sprout-packs|sprout-corpus)$/;

interface RoadmapViewProps {
  fridgeCourses?: FridgeLibraryItem[];
  userId?: string | null;
  completedLessons?: string[];
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  onJumpSpeak: () => void;
  onJumpReview?: () => void;
}

const ROADMAP_STOPS = [
  {
    step: "01",
    title: "Ear Foundation & Tone Shelves",
    laneNote: "High/mid/low pitch contrasts and everyday greetings",
    detail:
      "Starts with listening before reading: six Cantonese tone shelves or four Taiwan Mandarin contours paired with L1 Phrase Packs.",
    status: "Linked to Speak L1",
  },
  {
    step: "02",
    title: "Daily Questions & Softeners",
    laneNote: "Sentence-final particles, polite openings, and asking why",
    detail:
      "Builds natural conversational rhythm (點解呀, 唔好意思, 到了嗎) with HK ↔ Taiwan Bridge flips.",
    status: "Linked to Speak L1–L2",
  },
  {
    step: "03",
    title: "City Errands, Food & Time",
    laneNote: "Buying tickets, comparing prices, and elapsed time",
    detail:
      "Connects local course video stops and shadowing transcripts directly into Ear Review cards once the local plugin is attached.",
    status: "Coming soon · Local plugin",
  },
  {
    step: "04",
    title: "Stories, Nuance & Longer Turns",
    laneNote: "Result complements, comparisons, and connected stories",
    detail:
      "Unlocks multi-turn shadowing clips, graded readers, and tutor-driven story retelling.",
    status: "Coming soon · Local plugin",
  },
  {
    step: "05",
    title: "Personal Media & Immersion Loop",
    laneNote: "Podcasts, native clips, and live 1-on-1 tutor briefs",
    detail:
      "Closes the loop between real conversations, your personal corpus lake, and pluggable self-hosted course libraries.",
    status: "Coming soon · Local plugin",
  },
];

export function RoadmapView({
  fridgeCourses = [],
  userId = null,
  completedLessons,
  onToggleLessonDone,
  onJumpSpeak,
  onJumpReview,
}: RoadmapViewProps) {
  const [selectedStep, setSelectedStep] = useState(ROADMAP_STOPS[0].step);
  const activeStop = ROADMAP_STOPS.find((s) => s.step === selectedStep) ?? ROADMAP_STOPS[0];
  const hasFridgeCatalog = Boolean(findCatalogLibrary(fridgeCourses));

  return (
    <div className="sp-stack">
      {hasFridgeCatalog ? (
        <FridgeCourseStudio
          fridgeItems={fridgeCourses}
          userId={userId}
          completedLessons={completedLessons}
          onToggleLessonDone={onToggleLessonDone}
          onJumpSpeak={onJumpSpeak}
          onJumpReview={onJumpReview}
          initialMode="roadmap"
        />
      ) : (
        <section className="sp-card sp-stack" aria-labelledby="roadmap-heading">
          <div className="sp-row sp-row--between">
            <div>
              <p className="sp-eyebrow">SPROUT ROADMAP</p>
              <h2 id="roadmap-heading">Course roadmap</h2>
            </div>
            <span className="sp-pill sp-pill--soon">Coming soon · Cozy Fridge</span>
          </div>

          <p className="sp-muted" style={{ margin: 0 }}>
            Open CC-BY phrase packs are available now. Publish personal courses to Cozy Fridge with <code>fridge freeze &lt;folder&gt; --ns sprout/courses --publish --app sprout</code> to show course lessons and progress here.
          </p>

          <div className="sp-grid-2">
            <div className="sp-roadmap-path" aria-label="Roadmap stops">
              {ROADMAP_STOPS.map((stop) => (
                <Button
                  key={stop.step}
                  className="sp-stop"
                  data-selected={selectedStep === stop.step}
                  aria-pressed={selectedStep === stop.step}
                  onClick={() => setSelectedStep(stop.step)}
                >
                  <span className="sp-stop-num">{stop.step}</span>
                  <div>
                    <div className="sp-row sp-row--between">
                      <strong>{stop.title}</strong>
                    </div>
                    <div className="sp-muted" style={{ marginTop: 2 }}>
                      {stop.laneNote}
                    </div>
                  </div>
                </Button>
              ))}
            </div>

            <aside className="sp-phrase-row sp-stack" aria-live="polite">
              <div className="sp-row sp-row--between">
                <span className="sp-eyebrow">STOP {activeStop.step}</span>
                <span className="sp-pill sp-pill--soon">{activeStop.status}</span>
              </div>
              <h3>{activeStop.title}</h3>
              <p style={{ margin: 0 }}>{activeStop.detail}</p>
              <div className="sp-row">
                <Button className="sp-btn--primary" onClick={onJumpSpeak}>
                  <Compass size={16} aria-hidden="true" />
                  Practice matching Phrase Packs
                </Button>
              </div>
            </aside>
          </div>
        </section>
      )}
    </div>
  );
}

interface CoursesViewProps {
  openLesson?: CourseRef | null;
  fridgeCourses?: FridgeLibraryItem[];
  userId?: string | null;
  completedLessons?: string[];
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  onJumpSpeak: () => void;
  onJumpReview?: () => void;
}

const COURSE_SLOTS = [
  {
    id: "slot-canto-foundation",
    title: "Cantonese Spoken Foundation",
    subtitle: "Pluggable personal video course slot",
    detail:
      "Connect your local Sprout plugin to browse course videos, timestamped shadowing lines, and phrase drills from your own files.",
  },
  {
    id: "slot-mando-foundation",
    title: "Taiwan Mandarin Conversation",
    subtitle: "Pluggable personal video course slot",
    detail:
      "Maps local course episodes onto Taiwan Mandarin Phrase Packs and side-by-side Cantonese Bridge comparisons.",
  },
  {
    id: "slot-tutor-syllabus",
    title: "Custom 1-on-1 Tutor Track",
    subtitle: "Auto-built from your saved sessions",
    detail:
      "Planned view that organizes your weekly tutor notes and saved phrases into a course timeline.",
  },
];

export function CoursesView({
  openLesson = null,
  fridgeCourses = [],
  userId = null,
  completedLessons,
  onToggleLessonDone,
  onJumpSpeak,
  onJumpReview,
}: CoursesViewProps) {
  const [selectedId, setSelectedId] = useState(COURSE_SLOTS[0].id);
  const selected = COURSE_SLOTS.find((c) => c.id === selectedId) ?? COURSE_SLOTS[0];
  const visibleCourseLibs = fridgeCourses.filter((item) => !DATA_ONLY_LIB_RE.test(item.label));
  const hasFridgeCatalog = Boolean(findCatalogLibrary(visibleCourseLibs));
  const extraFridgeItems = hasFridgeCatalog
    ? visibleCourseLibs.filter((item) => !CATALOG_PACK_RE.test(item.label))
    : visibleCourseLibs;

  if (visibleCourseLibs.length > 0) {
    return (
      <div className="sp-stack">
        {hasFridgeCatalog && (
          <FridgeCourseStudio
            fridgeItems={visibleCourseLibs}
            userId={userId}
            completedLessons={completedLessons}
            onToggleLessonDone={onToggleLessonDone}
            onJumpSpeak={onJumpSpeak}
            onJumpReview={onJumpReview}
            initialMode="courses"
            openLesson={openLesson}
          />
        )}
        {extraFridgeItems.length > 0 && <FridgeCourses items={extraFridgeItems} />}
      </div>
    );
  }

  return (
    <section className="sp-card sp-stack" aria-labelledby="courses-heading">
      <div className="sp-row sp-row--between">
        <div>
          <p className="sp-eyebrow">VIDEO COURSES · COZY FRIDGE</p>
          <h2 id="courses-heading">Course Library</h2>
        </div>
        <span className="sp-pill sp-pill--soon">Coming soon · Cozy Fridge</span>
      </div>

      <p className="sp-muted" style={{ margin: 0 }}>
        No purchased or copyrighted video courses are stored in Cozy Commons. Publish a personal course archive with <code>fridge freeze &lt;folder&gt; --ns sprout/courses --publish --app sprout</code> to stream it here from your Drive via the VPS hot cache.
      </p>

      <div className="sp-grid-2">
        {COURSE_SLOTS.map((slot) => (
          <Button
            key={slot.id}
            className="sp-stop"
            data-selected={selectedId === slot.id}
            aria-pressed={selectedId === slot.id}
            onClick={() => setSelectedId(slot.id)}
          >
            <span className="sp-stop-num">
              <Film size={16} aria-hidden="true" />
            </span>
            <div>
              <strong>{slot.title}</strong>
              <div className="sp-muted" style={{ marginTop: 2 }}>
                {slot.subtitle}
              </div>
            </div>
          </Button>
        ))}
      </div>

      <div className="sp-phrase-row sp-stack">
        <div className="sp-row sp-row--between">
          <h3>{selected.title}</h3>
          <span className="sp-pill sp-pill--soon">Coming soon</span>
        </div>
        <p style={{ margin: 0 }}>{selected.detail}</p>
        <div className="sp-row">
          <Button className="sp-btn--primary" onClick={onJumpSpeak}>
            Practice open Phrase Packs now
          </Button>
        </div>
      </div>
    </section>
  );
}

interface LibraryViewProps {
  onJumpCorpus: () => void;
}

const LIBRARY_SURFACES = [
  {
    id: "watch-archive",
    title: "Watch Archive & Shadowing Clips",
    icon: Film,
    detail:
      "Save timestamped clips from your own local media library and loop difficult turns with dual subtitles.",
  },
  {
    id: "graded-readers",
    title: "Graded Readers & Short Stories",
    icon: BookOpen,
    detail:
      "Line-by-line listening stories linked to your known vocabulary band. Open creator links are already live in Corpus → Learn Shelf.",
  },
  {
    id: "character-lab",
    title: "Characters & Radicals",
    icon: Sparkles,
    detail:
      "Interactive character families, Hong Kong vs Taiwan character bridges, and figure-of-speech clusters.",
  },
];

export function LibraryView({ onJumpCorpus }: LibraryViewProps) {
  const [selectedId, setSelectedId] = useState(LIBRARY_SURFACES[0].id);
  const selected = LIBRARY_SURFACES.find((s) => s.id === selectedId) ?? LIBRARY_SURFACES[0];

  return (
    <section className="sp-card sp-stack" aria-labelledby="library-heading">
      <div className="sp-row sp-row--between">
        <div>
          <p className="sp-eyebrow">LIBRARY &amp; STUDY TOOLS</p>
          <h2 id="library-heading">Watch, Readers &amp; Character Lab</h2>
        </div>
        <span className="sp-pill sp-pill--soon">Coming soon</span>
      </div>

      <div className="sp-grid-2">
        {LIBRARY_SURFACES.map((item) => {
          const IconComp = item.icon;
          return (
            <Button
              key={item.id}
              className="sp-stop"
              data-selected={selectedId === item.id}
              aria-pressed={selectedId === item.id}
              onClick={() => setSelectedId(item.id)}
            >
              <span className="sp-stop-num">
                <IconComp size={16} aria-hidden="true" />
              </span>
              <div>
                <strong>{item.title}</strong>
                <div className="sp-muted" style={{ marginTop: 2 }}>
                  Preview planned feature
                </div>
              </div>
            </Button>
          );
        })}
      </div>

      <div className="sp-phrase-row sp-stack">
        <div className="sp-row sp-row--between">
          <h3>{selected.title}</h3>
          <span className="sp-pill sp-pill--soon">Coming soon</span>
        </div>
        <p style={{ margin: 0 }}>{selected.detail}</p>
        <div className="sp-row">
          <Button className="sp-btn--primary" onClick={onJumpCorpus}>
            Open Learn Shelf &amp; Saved Phrases
          </Button>
        </div>
      </div>
    </section>
  );
}
