import React, { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { BookOpen, Compass, ExternalLink, Film, Link2, Plug, Sparkles } from "lucide-react";
import type { PluginCourseSummary } from "../../../src/release";
import type { FridgeLibraryItem } from "../api";
import { FridgeCourses } from "./FridgeCourses";
import { FridgeCourseStudio } from "./FridgeCourseStudio";

const CATALOG_PACK_RE = /^(sprout-catalog|sprout-pdfs|sprout-canto-mando-|sprout-cantonese-)/;

type PluginStatus = "unconfigured" | "connected" | "offline";

interface RoadmapViewProps {
  fridgeCourses?: FridgeLibraryItem[];
  userId?: string | null;
  completedLessons?: string[];
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  localPluginUrl: string;
  pluginStatus: PluginStatus;
  pluginCourses: PluginCourseSummary[];
  onSavePluginUrl: (url: string) => Promise<void>;
  onJumpSpeak: () => void;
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
  localPluginUrl,
  pluginStatus,
  pluginCourses,
  onSavePluginUrl,
  onJumpSpeak,
}: RoadmapViewProps) {
  const [selectedStep, setSelectedStep] = useState(ROADMAP_STOPS[0].step);
  const [pluginDraft, setPluginDraft] = useState(localPluginUrl);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setPluginDraft(localPluginUrl);
  }, [localPluginUrl]);

  const activeStop = ROADMAP_STOPS.find((s) => s.step === selectedStep) ?? ROADMAP_STOPS[0];

  async function handlePluginSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      await onSavePluginUrl(pluginDraft.trim());
      setNotice(
        pluginDraft.trim()
          ? "Saved local Sprout plugin URL and checked for live packs and courses."
          : "Cleared local Sprout plugin URL.",
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not save plugin URL");
    } finally {
      setSaving(false);
    }
  }

  const hasFridgeCatalog = fridgeCourses.some((item) => item.label === "sprout-catalog");

  return (
    <div className="sp-stack">
      {hasFridgeCatalog && (
        <FridgeCourseStudio
          fridgeItems={fridgeCourses}
          userId={userId}
          completedLessons={completedLessons}
          onToggleLessonDone={onToggleLessonDone}
          initialMode="roadmap"
        />
      )}
      {pluginCourses.length > 0 && (
        <section className="sp-card sp-stack" aria-labelledby="connected-roadmap-heading">
          <div className="sp-row sp-row--between">
            <div>
              <p className="sp-eyebrow">LOCAL PLUGIN · LIVE COURSE ROADMAPS</p>
              <h2 id="connected-roadmap-heading">Your connected courses ({pluginCourses.length})</h2>
            </div>
            <span className="sp-pill sp-pill--ok">Connected</span>
          </div>
          <div className="sp-grid-2">
            {pluginCourses.map((course) => (
              <article key={course.id} className="sp-phrase-row sp-stack">
                <div className="sp-row sp-row--between">
                  <strong>{course.title}</strong>
                  <span className="sp-pill">{course.lesson_count} lessons</span>
                </div>
                <div className="sp-row">
                  <a
                    className="sp-back"
                    href={course.roadmap_url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open course roadmap
                    <ExternalLink size={14} aria-hidden="true" />
                  </a>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      <section className="sp-card sp-stack" aria-labelledby="roadmap-heading">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">SPROUT ROADMAP · REFERENCE SURFACE</p>
            <h2 id="roadmap-heading">Visual stepping-stone path</h2>
          </div>
          <span className="sp-pill sp-pill--soon">Coming soon · Pluggable sync</span>
        </div>

        <p className="sp-muted" style={{ margin: 0 }}>
          Every stop on the Sprout Roadmap stays here as a clickable blueprint. Public Cozy Commons ships open CC-BY Phrase Packs today; connecting your private local Sprout server will re-enable full course stops and progress rings.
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

      <section className="sp-card sp-stack" aria-labelledby="plugin-heading">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">BRING YOUR OWN LOCAL EXTENSION</p>
            <h3 id="plugin-heading">Local Sprout Plugin Endpoint</h3>
          </div>
          <span className={pluginStatus === "connected" ? "sp-pill sp-pill--ok" : "sp-pill"}>
            <Plug size={13} aria-hidden="true" />
            {pluginStatus === "connected"
              ? "Connected"
              : pluginStatus === "offline"
                ? "Offline · using open packs"
                : "Not connected"}
          </span>
        </div>
        <p className="sp-muted" style={{ margin: 0 }}>
          Optional HTTPS or localhost URL (for example your private Tailscale Mac mini) where self-hosted video courses, local audio caches, and private corpora live. Nothing private is uploaded to Cozy Commons.
        </p>
        <form className="sp-row" onSubmit={handlePluginSave}>
          <input
            aria-label="Local Sprout plugin URL"
            className="sp-input"
            style={{ flex: "1 1 260px" }}
            value={pluginDraft}
            onChange={(e) => setPluginDraft(e.target.value)}
            placeholder="https://mini.tailnet.ts.net:8445 or http://localhost:8445"
          />
          <Button type="submit" className="sp-btn--primary" disabled={saving}>
            <Link2 size={16} aria-hidden="true" />
            Save plugin URL
          </Button>
        </form>
        {notice && <div className="sp-banner" role="status">{notice}</div>}
      </section>
    </div>
  );
}

interface CoursesViewProps {
  fridgeCourses?: FridgeLibraryItem[];
  userId?: string | null;
  completedLessons?: string[];
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  pluginCourses: PluginCourseSummary[];
  pluginStatus: PluginStatus;
  onOpenRoadmap: () => void;
  onJumpSpeak: () => void;
}

const COURSE_SLOTS = [
  {
    id: "slot-canto-foundation",
    title: "Cantonese Spoken Foundation",
    subtitle: "Pluggable personal video course slot",
    detail:
      "Connect your local Sprout plugin to browse video stops, timestamped shadowing lines, and 1-tap Stop-Bridge drills without hosting paid videos in public OSS.",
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
      "Future stop-based view compiling your weekly tutor notes and corpus lake dumps into a clickable course timeline.",
  },
];

export function CoursesView({
  fridgeCourses = [],
  userId = null,
  completedLessons,
  onToggleLessonDone,
  pluginCourses,
  pluginStatus,
  onOpenRoadmap,
  onJumpSpeak,
}: CoursesViewProps) {
  const [selectedId, setSelectedId] = useState(COURSE_SLOTS[0].id);
  const selected = COURSE_SLOTS.find((c) => c.id === selectedId) ?? COURSE_SLOTS[0];
  const hasFridgeCatalog = fridgeCourses.some((item) => item.label === "sprout-catalog");
  const extraFridgeItems = hasFridgeCatalog
    ? fridgeCourses.filter((item) => !CATALOG_PACK_RE.test(item.label))
    : fridgeCourses;

  if (fridgeCourses.length > 0 || pluginCourses.length > 0) {
    return (
      <div className="sp-stack">
        {hasFridgeCatalog && (
          <FridgeCourseStudio
            fridgeItems={fridgeCourses}
            userId={userId}
            completedLessons={completedLessons}
            onToggleLessonDone={onToggleLessonDone}
            initialMode="courses"
          />
        )}
        {extraFridgeItems.length > 0 && <FridgeCourses items={extraFridgeItems} />}
        {pluginCourses.length > 0 && (
          <section className="sp-card sp-stack" aria-labelledby="courses-heading">
            <div className="sp-row sp-row--between">
              <div>
                <p className="sp-eyebrow">VIDEO COURSES · LOCAL PLUGIN LIVE</p>
                <h2 id="courses-heading">Course Library ({pluginCourses.length})</h2>
              </div>
              <span className="sp-pill sp-pill--ok">Connected</span>
            </div>

            <p className="sp-muted" style={{ margin: 0 }}>
              Loaded directly from your private local Sprout server over HTTPS. Videos and transcripts stay on your machine and never touch Cozy Commons.
            </p>

            <div className="sp-grid-2">
              {pluginCourses.map((course) => (
                <article key={course.id} className="sp-phrase-row sp-stack">
                  <div className="sp-row sp-row--between">
                    <strong>{course.title}</strong>
                    <span className="sp-pill">{course.lesson_count} lessons</span>
                  </div>
                  <div className="sp-row">
                    <a
                      className="sp-back"
                      href={course.roadmap_url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open course roadmap
                      <ExternalLink size={14} aria-hidden="true" />
                    </a>
                  </div>
                </article>
              ))}
            </div>

            <div className="sp-row">
              <Button className="sp-btn--primary" onClick={onJumpSpeak}>
                Practice connected Phrase Packs
              </Button>
              <Button onClick={onOpenRoadmap}>Plugin settings</Button>
            </div>
          </section>
        )}
      </div>
    );
  }

  return (
    <section className="sp-card sp-stack" aria-labelledby="courses-heading">
      <div className="sp-row sp-row--between">
        <div>
          <p className="sp-eyebrow">VIDEO COURSES · PLUGGABLE REFERENCE</p>
          <h2 id="courses-heading">Course Library</h2>
        </div>
        <span className="sp-pill sp-pill--soon">
          {pluginStatus === "offline" ? "Plugin offline" : "Coming soon · Local plugin only"}
        </span>
      </div>

      <p className="sp-muted" style={{ margin: 0 }}>
        No purchased or copyrighted video courses are stored in Cozy Commons. Publish a personal course archive with <code>fridge freeze &lt;folder&gt; --ns sprout/courses --publish --app sprout</code> to stream it here from your Drive via the VPS hot cache, or connect a local plugin server.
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
          <Button className="sp-btn--primary" onClick={onOpenRoadmap}>
            Configure local plugin URL
          </Button>
          <Button onClick={onJumpSpeak}>Practice open Phrase Packs now</Button>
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
    title: "Character Cohesion & Radical Lab",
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
          <p className="sp-eyebrow">LIBRARY &amp; STUDY TOOLS · REFERENCE</p>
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
                  Click to preview planned workflow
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
            Open live Learn Shelf &amp; Corpus Lake
          </Button>
        </div>
      </div>
    </section>
  );
}
