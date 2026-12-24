import React, { useEffect, useMemo, useRef, useState } from "react";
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
  onImportPack: (packId: string, itemId?: string) => Promise<void>;
  onSelectTonePhrase: (hanzi: string, reading: string, units: [string, string][]) => void;
  onWarmPack?: (pack: PhrasePack) => void;
}

const LEVELS = ["ALL", "L1", "L2", "L3", "L4"] as const;

export function SpeakView({
  lane,
  bridgeVisible,
  packs,
  packSourceLabel = "OPEN CC-BY PHRASE PACKS",
  minimalPairs,
  onImportPack,
  onSelectTonePhrase,
  onWarmPack,
}: SpeakViewProps) {
  const [levelFilter, setLevelFilter] = useState<(typeof LEVELS)[number]>("ALL");
  const [selectedPackId, setSelectedPackId] = useState<string>(packs[0]?.id ?? "");
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const abortPlayRef = useRef(false);

  const visiblePacks = useMemo(
    () => (levelFilter === "ALL" ? packs : packs.filter((p) => p.level === levelFilter)),
    [packs, levelFilter],
  );

  const activePack = useMemo(() => {
    return visiblePacks.find((p) => p.id === selectedPackId) ?? visiblePacks[0] ?? null;
  }, [visiblePacks, selectedPackId]);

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
      const text = lane === "cantonese" ? item.canto_trad : item.mando_trad;
      const clipUrl = lane === "cantonese" ? item.audio_canto_url : item.audio_mando_url;
      await playPhraseAudio(clipUrl, text, lane, 0.9);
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

  const otherLane: Lane = lane === "cantonese" ? "mandarin" : "cantonese";
  const otherLabel = otherLane === "cantonese" ? "HK Cantonese" : "Taiwan Mandarin";

  return (
    <div className="sp-stack">
      <section className="sp-card sp-stack" aria-labelledby="speak-packs-heading">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">{packSourceLabel}</p>
            <h2 id="speak-packs-heading">Speak by phrase and cadence</h2>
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
                      {pack.saved_count}/{pack.items.length} queued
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
                Queue pack to review
              </Button>
            </div>
          </div>

          {activePack.character_hooks.length > 0 && (
            <div className="sp-hooks" aria-label="Character cohesion hooks">
              <span className="sp-eyebrow">CHARACTER HOOKS &amp; FIGURES OF SPEECH</span>
              {activePack.character_hooks.map((hook) => (
                <div key={hook.char}>
                  <strong>{hook.char}</strong> — {hook.note}
                </div>
              ))}
            </div>
          )}

          <div className="sp-phrase-list">
            {activePack.items.map((item) => {
              const primaryHanzi = lane === "cantonese" ? item.canto_trad : item.mando_trad;
              const primaryReading = lane === "cantonese" ? item.canto_jyutping : item.mando_pinyin;
              const primaryUnits = lane === "cantonese" ? item.canto_units : item.mando_units;
              const primaryAudio = lane === "cantonese" ? item.audio_canto_url : item.audio_mando_url;
              const bridgeHanzi = lane === "cantonese" ? item.mando_trad : item.canto_trad;
              const bridgeReading = lane === "cantonese" ? item.mando_pinyin : item.canto_jyutping;
              const bridgeAudio = lane === "cantonese" ? item.audio_mando_url : item.audio_canto_url;

              return (
                <article key={item.id} className="sp-phrase-row">
                  <div className="sp-row sp-row--between">
                    <div>
                      <div className="sp-hanzi">{primaryHanzi}</div>
                      <div className="sp-reading">{primaryReading}</div>
                      <div>{item.english}</div>
                    </div>
                    <div className="sp-row">
                      <Button
                        className="sp-btn--sm"
                        aria-label={`Play ${primaryHanzi}`}
                        onClick={() => handlePlaySingle(item.id, primaryHanzi, lane, primaryAudio)}
                      >
                        <Volume2 size={15} aria-hidden="true" />
                        {playingId === item.id ? "Playing" : primaryAudio ? "Play clip" : "Listen"}
                      </Button>
                      <Button
                        className="sp-btn--sm"
                        onClick={() => onSelectTonePhrase(primaryHanzi, primaryReading, primaryUnits)}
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
                          <strong>{otherLabel}:</strong> {bridgeHanzi} ({bridgeReading})
                        </span>
                        <Button
                          className="sp-btn--sm sp-btn--ghost"
                          aria-label={`Play ${otherLabel} equivalent`}
                          onClick={() => handlePlaySingle(`${item.id}-bridge`, bridgeHanzi, otherLane, bridgeAudio)}
                        >
                          <Volume2 size={14} aria-hidden="true" />
                          Hear {otherLane === "cantonese" ? "HK" : "TW"}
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
