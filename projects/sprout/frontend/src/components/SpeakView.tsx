import React, { useEffect, useMemo, useRef, useState } from "react";
import { bridgeNames, phraseIn } from "../languages";
import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Check, ChevronDown, Plus, Square, Volume2 } from "lucide-react";
import type { Lane, MinimalPair, PhrasePack } from "../api";
import { playPhraseAudio, stopSpeaking } from "../speech";

interface SpeakViewProps {
  lane: Lane;
  bridgeVisible: boolean;
  packs: PhrasePack[];
  packSourceLabel?: string;
  minimalPairs: MinimalPair[];
  /** The level of the first pack to show. The learner's own pick wins. */
  startBand?: number | null;
  onImportPack: (packId: string, itemId?: string) => Promise<void>;
  onSelectTonePhrase: (hanzi: string, reading: string, units: [string, string][]) => void;
  onWarmPack?: (pack: PhrasePack) => void;
}

const LEVELS = ["ALL", "L1", "L2", "L3", "L4"] as const;

/** The first pack at this level, or at the nearest one below it. */
export function firstPack(packs: readonly PhrasePack[], band: number | null): PhrasePack | null {
  const below = band === null ? [] : packs.filter((pack) => pack.band <= band);
  const best = Math.max(...below.map((pack) => pack.band));
  return below.find((pack) => pack.band === best) ?? packs[0] ?? null;
}

export function SpeakView({
  lane,
  bridgeVisible,
  packs,
  packSourceLabel = "PHRASE PACKS",
  minimalPairs,
  startBand = null,
  onImportPack,
  onSelectTonePhrase,
  onWarmPack,
}: SpeakViewProps) {
  const [levelFilter, setLevelFilter] = useState<(typeof LEVELS)[number]>("ALL");
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const abortPlayRef = useRef(false);

  const visiblePacks = useMemo(
    () => (levelFilter === "ALL" ? packs : packs.filter((p) => p.level === levelFilter)),
    [packs, levelFilter],
  );

  const activePack = useMemo(() => {
    return visiblePacks.find((p) => p.id === selectedPackId) ?? firstPack(visiblePacks, startBand);
  }, [visiblePacks, selectedPackId, startBand]);

  useEffect(() => {
    if (activePack && onWarmPack) {
      onWarmPack(activePack);
    }
  }, [activePack, onWarmPack]);

  async function handlePlaySingle(id: string, text: string, targetLane: Lane, audioUrl?: string) {
    abortPlayRef.current = true;
    stopSpeaking();
    setPlayingId(id);
    await playPhraseAudio(audioUrl, text, targetLane);
    setPlayingId((curr) => (curr === id ? null : curr));
  }

  async function handleListenAll(pack: PhrasePack) {
    if (playingId === `pack:${pack.id}`) {
      abortPlayRef.current = true;
      stopSpeaking();
      setPlayingId(null);
      return;
    }
    abortPlayRef.current = false;
    setPlayingId(`pack:${pack.id}`);
    for (const item of pack.items) {
      if (abortPlayRef.current) break;
      const { text, audio } = phraseIn(item, lane);
      await playPhraseAudio(audio, text, lane, 0.9);
      if (abortPlayRef.current) break;
      await new Promise((r) => setTimeout(r, 420));
    }
    setPlayingId(null);
  }

  async function handleImport(packId: string, itemId?: string) {
    const key = itemId ?? packId;
    setBusyKey(key);
    try {
      await onImportPack(packId, itemId);
    } finally {
      setBusyKey(null);
    }
  }

  const otherLane = bridgeNames[lane].to;
  const { name: otherLabel, place: otherPlace } = bridgeNames[otherLane];

  return (
    <div className="sp-stack">
      <section className="sp-card sp-stack" aria-labelledby="speak-packs-heading">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">{packSourceLabel}</p>
            <h2 id="speak-packs-heading">Pick something to say</h2>
          </div>
          <div className="sp-seg" role="group" aria-label="Filter packs by level">
            {LEVELS.map((lvl) => (
              <Button
                key={lvl}
                data-active={levelFilter === lvl}
                aria-pressed={levelFilter === lvl}
                onClick={() => setLevelFilter(lvl)}
              >
                {lvl === "ALL" ? "All" : lvl}
              </Button>
            ))}
          </div>
        </div>

        <div className="sp-grid-2">
          {visiblePacks.map((pack) => {
            const isSelected = activePack?.id === pack.id;
            return (
              <Button
                key={pack.id}
                className="sp-stop"
                data-selected={isSelected}
                aria-pressed={isSelected}
                onClick={() => setSelectedPackId(pack.id)}
              >
                <span className="sp-stop-num">{pack.level}</span>
                <div>
                  <div className="sp-row sp-row--between">
                    <strong>{pack.title}</strong>
                    <span className="sp-pill">
                      {pack.saved_count} of {pack.items.length} saved
                    </span>
                  </div>
                  <p className="sp-muted" style={{ margin: "4px 0 0" }}>
                    {pack.focus}
                  </p>
                </div>
              </Button>
            );
          })}
        </div>
      </section>

      {activePack && (
        <section className="sp-card sp-stack" aria-labelledby="active-pack-heading">
          <div className="sp-row sp-row--between">
            <div>
              <p className="sp-eyebrow">
                {activePack.level} · {activePack.license}
              </p>
              <h2 id="active-pack-heading">{activePack.title}</h2>
              <p className="sp-muted" style={{ margin: "4px 0 0" }}>
                {activePack.focus}
              </p>
            </div>
            <div className="sp-row">
              <Button
                className="sp-btn--primary"
                onClick={() => handleListenAll(activePack)}
              >
                {playingId === `pack:${activePack.id}` ? (
                  <>
                    <Square size={16} aria-hidden="true" />
                    Stop listening
                  </>
                ) : (
                  <>
                    <Volume2 size={16} aria-hidden="true" />
                    Listen all {activePack.items.length}
                  </>
                )}
              </Button>
              <Button
                disabled={busyKey === activePack.id}
                onClick={() => handleImport(activePack.id)}
              >
                <Plus size={16} aria-hidden="true" />
                Save all to review
              </Button>
            </div>
          </div>

          {activePack.character_hooks.length > 0 && (
            <div className="sp-hooks" aria-label="Character cohesion hooks">
              <span className="sp-eyebrow">GOOD TO KNOW</span>
              {activePack.character_hooks.map((hook) => (
                <div key={hook.char}>
                  <strong>{hook.char}</strong> · {hook.note}
                </div>
              ))}
            </div>
          )}

          <div className="sp-phrase-list">
            {activePack.items.map((item) => {
              const [primary, bridge] = [phraseIn(item, lane), phraseIn(item, otherLane)];

              return (
                <article key={item.id} className="sp-phrase-row">
                  <div className="sp-row sp-row--between">
                    <div>
                      <div className="sp-hanzi">{primary.text}</div>
                      <div className="sp-reading">{primary.reading}</div>
                      <div>{item.english}</div>
                    </div>
                    <div className="sp-row">
                      <Button
                        className="sp-btn--sm"
                        aria-label={`Play ${primary.text}`}
                        onClick={() => handlePlaySingle(item.id, primary.text, lane, primary.audio)}
                      >
                        <Volume2 size={15} aria-hidden="true" />
                        {playingId === item.id ? "Playing" : primary.audio ? "Play clip" : "Listen"}
                      </Button>
                      <Button
                        className="sp-btn--sm"
                        onClick={() => onSelectTonePhrase(primary.text, primary.reading, primary.units)}
                      >
                        Tone Mirror
                      </Button>
                      <Button
                        className="sp-btn--sm"
                        disabled={item.in_review || busyKey === item.id}
                        onClick={() => handleImport(activePack.id, item.id)}
                      >
                        {item.in_review ? (
                          <>
                            <Check size={14} aria-hidden="true" />
                            Queued
                          </>
                        ) : (
                          <>
                            <Plus size={14} aria-hidden="true" />
                            Review
                          </>
                        )}
                      </Button>
                    </div>
                  </div>

                  {bridgeVisible && (
                    <div className="sp-bridge-box">
                      <div className="sp-row sp-row--between">
                        <span>
                          <strong>{otherLabel}:</strong> {bridge.text} ({bridge.reading})
                        </span>
                        <Button
                          className="sp-btn--sm sp-btn--ghost"
                          aria-label={`Play ${otherLabel} equivalent`}
                          onClick={() => handlePlaySingle(`${item.id}-bridge`, bridge.text, otherLane, bridge.audio)}
                        >
                          <Volume2 size={14} aria-hidden="true" />
                          Hear {otherPlace}
                        </Button>
                      </div>
                      {item.bridge_notes && item.bridge_notes.length > 0 && (
                        <div className="sp-muted" style={{ marginTop: 4 }}>
                          {item.bridge_notes
                            .map((entry) => (typeof entry === "string" ? entry : entry.note))
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      )}

      {minimalPairs.length > 0 && (
        <section className="sp-card">
          <Collapsible>
            <CollapsibleTrigger className="sp-btn sp-btn--ghost" style={{ width: "100%", justifyContent: "space-between" }}>
              <span>Tone minimal pairs ({minimalPairs.length} contrasts)</span>
              <ChevronDown size={18} aria-hidden="true" />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="sp-grid-2" style={{ marginTop: 12 }}>
                {minimalPairs.map((pair) => (
                  <div key={pair.id} className="sp-phrase-row">
                    <div className="sp-row sp-row--between">
                      <strong>{pair.focus}</strong>
                      <span className="sp-pill">{pair.corpus_anchor}</span>
                    </div>
                    <p className="sp-muted" style={{ margin: 0 }}>
                      {pair.contrast}
                    </p>
                    <div className="sp-row">
                      <Button
                        className="sp-btn--sm"
                        onClick={() => handlePlaySingle(`${pair.id}-a`, pair.a.hanzi, lane)}
                      >
                        <Volume2 size={14} aria-hidden="true" />
                        {pair.a.hanzi} ({pair.a.reading}) · {pair.a.english}
                      </Button>
                      <Button
                        className="sp-btn--sm"
                        onClick={() => handlePlaySingle(`${pair.id}-b`, pair.b.hanzi, lane)}
                      >
                        <Volume2 size={14} aria-hidden="true" />
                        {pair.b.hanzi} ({pair.b.reading}) · {pair.b.english}
                      </Button>
                    </div>
                    <p className="sp-muted" style={{ margin: 0 }}>
                      {pair.tip}
                    </p>
                  </div>
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </section>
      )}
    </div>
  );
}
