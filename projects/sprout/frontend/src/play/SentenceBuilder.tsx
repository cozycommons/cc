import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { ALargeSmall, ArrowRight, Mic, RotateCcw, Sparkles, Volume2, X } from "lucide-react";
import type { BiteItem, LaneType } from "../../../src/contracts/watch.ts";
import type { ReadingMode, SavedLine, UserPrefs, UserPrefsPatch } from "../../../src/contracts/words.ts";
import { Avatar, companionOf } from "../Avatar";
import { loadCharacterData, peekCharacterData } from "../characters/lookup";
import type { CharEntry } from "../characters/data";
import { graphApi } from "../clients/graph";
import type { Graph } from "../graph/model";
import type { ShadowRequest } from "../shell";
import { RubyText, RubyWord } from "../tone/RubyText";
import type { ClipAudio } from "../words/audio";
import { buildPlayDeck, shadowRequestFor, type PlaySentence } from "./sentences";
import { buildTileRound, validateAssembly, type WordTile } from "./tiles";
import "./play.css";

export interface SentenceBuilderProps {
  lane: LaneType;
  prefs: UserPrefs;
  savedLines: readonly SavedLine[];
  bites?: readonly BiteItem[];
  graph?: Graph;
  audio: ClipAudio;
  onPrefsChange: (patch: UserPrefsPatch) => Promise<void>;
  onShadow: (request: ShadowRequest) => void;
  onStateChanged: () => Promise<void>;
  onClose: () => void;
}

const CHEERS = ["Nailed it!", "Spot on!", "Nice build!", "Smooth!"];

export function SentenceBuilder({
  lane,
  prefs,
  savedLines,
  bites,
  graph,
  audio,
  onPrefsChange,
  onShadow,
  onStateChanged,
  onClose,
}: SentenceBuilderProps) {
  const kidsMode = prefs.audience_preset === "kids";
  const companion = companionOf(prefs);
  const [roundNum, setRoundNum] = useState(0);
  const [index, setIndex] = useState(0);
  const [placed, setPlaced] = useState<WordTile[]>([]);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [builtCount, setBuiltCount] = useState(0);
  const [charData, setCharData] = useState<ReadonlyMap<string, CharEntry> | null>(peekCharacterData);
  const creditedRef = useRef<Set<string>>(new Set());
  const readingScaffold = useRef<ReadingMode>("both");
  if (prefs.reading_mode !== "hanzi") readingScaffold.current = prefs.reading_mode;

  useEffect(() => {
    if (charData) return;
    let alive = true;
    void loadCharacterData().then((loaded) => {
      if (alive) setCharData(loaded);
    });
    return () => {
      alive = false;
    };
  }, [charData]);

  const deck = useMemo<PlaySentence[]>(
    () => buildPlayDeck({ lane, kidsMode, savedLines, bites, graph, limit: 5, round: roundNum }),
    [lane, kidsMode, savedLines, bites, graph, roundNum],
  );

  // Pre-warm real clip audio refs if any saved sentences / bites carry real recordings.
  useEffect(() => {
    const refs = deck.flatMap((item) => (item.audioRef ? [item.audioRef] : []));
    if (refs.length > 0) void audio.prepare(refs).catch(() => undefined);
  }, [deck, audio]);

  const sentence = deck[index];

  const charReadings = useMemo(() => {
    if (!charData) return undefined;
    const map = new Map<string, { reading: string; tone: number }>();
    for (const [char, entry] of charData) {
      map.set(char, lane === "cantonese" ? entry.canto : entry.mando);
    }
    return map;
  }, [charData, lane]);

  const tileRound = useMemo(() => {
    if (!sentence) return null;
    return buildTileRound({
      lane: sentence.lane,
      text: sentence.text,
      reading: sentence.reading,
      syllables: sentence.syllables,
      kidsMode,
      seed: `${sentence.id}:${roundNum}`,
      charReadings,
    });
  }, [sentence, kidsMode, roundNum, charReadings]);

  const check = useMemo(
    () => (tileRound ? validateAssembly(placed, tileRound.target) : { complete: false, correct: false, placedCount: 0, expectedCount: 0 }),
    [placed, tileRound],
  );

  // Credit Learning Graph once per solved sentence via /api/sprout/graph/node-event.
  useEffect(() => {
    if (!sentence || !check.correct) return;
    const creditKey = `${roundNum}:${sentence.id}`;
    if (creditedRef.current.has(creditKey)) return;
    creditedRef.current.add(creditKey);
    setBuiltCount((count) => count + 1);

    if (sentence.nodeIds.length > 0) {
      void Promise.allSettled(sentence.nodeIds.map((nodeId) => graphApi.event(nodeId, "recognized"))).then(() =>
        onStateChanged().catch(() => undefined),
      );
    }
  }, [sentence, check.correct, roundNum, onStateChanged]);

  const usedIds = useMemo(() => new Set(placed.map((tile) => tile.id)), [placed]);

  function placeTile(tile: WordTile) {
    if (!tileRound || check.correct || usedIds.has(tile.id)) return;
    if (placed.length >= tileRound.target.length) return;
    setPlaced((current) => [...current, tile]);
  }

  function removeTile(tileId: string) {
    if (check.correct) return;
    setPlaced((current) => current.filter((tile) => tile.id !== tileId));
  }

  function nextSentence() {
    setPlaced([]);
    setAudioError(null);
    setIndex((current) => current + 1);
  }

  function startNewRound() {
    creditedRef.current.clear();
    setBuiltCount(0);
    setPlaced([]);
    setAudioError(null);
    setIndex(0);
    setRoundNum((current) => current + 1);
  }

  function toggleReadings() {
    const next: ReadingMode = prefs.reading_mode === "hanzi" ? readingScaffold.current : "hanzi";
    void onPrefsChange({ reading_mode: next });
  }

  function playRealAudio() {
    if (!sentence?.audioRef) return;
    setAudioError(null);
    void audio.play(sentence.audioRef).catch(() => setAudioError("Clip audio is not available right now."));
  }

  const tileDisplayOpts = useMemo(
    () => ({ ...prefs.display_opts, textStep: 1 as const, wordUnderlines: false }),
    [prefs.display_opts],
  );

  if (!sentence || !tileRound) {
    return (
      <section className="pl-root pl-done" aria-label="Sentence builder complete" data-testid="sentence-builder-done">
        <Avatar id={companion} mood="cheer" size={128} />
        <h2>Great building!</h2>
        <p className="pl-dim">
          {builtCount === 1 ? "1 sentence built." : `${builtCount} sentences built.`}
        </p>
        <div className="pl-done-actions">
          <Button className="sf-btn" onClick={startNewRound}>
            Play another round
          </Button>
          <Button className="wd-chip" onClick={onClose}>
            Done
          </Button>
        </div>
      </section>
    );
  }

  const wrongComplete = check.complete && !check.correct;
  const shadowReq = shadowRequestFor(sentence, () => void onStateChanged().catch(() => undefined));
  const emptySlots = Math.max(0, tileRound.target.length - placed.length);
  const cheerText = CHEERS[index % CHEERS.length];

  return (
    <section className="pl-root" aria-label="Build sentences" data-testid="sentence-builder" data-kids={kidsMode}>
      <header className="pl-head">
        <Button className="sf-icon-btn" aria-label="Close sentence builder" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </Button>
        <progress max={deck.length || 1} value={index + (check.correct ? 1 : 0)} aria-label="Round progress" />
        {kidsMode && <span className="pl-badge">Kids</span>}
        <Button
          className="sf-icon-btn pl-aa"
          aria-label="Toggle readings"
          aria-pressed={prefs.reading_mode !== "hanzi"}
          onClick={toggleReadings}
        >
          <ALargeSmall size={20} aria-hidden="true" />
        </Button>
      </header>

      {audioError && <p className="wd-problem" role="alert">{audioError}</p>}

      <div className="pl-prompt">
        <span className="pl-source">
          {sentence.source === "saved" ? "From your saved sentences" : "Build the sentence"}
        </span>
        <h2 className="pl-english">{sentence.english}</h2>
        {sentence.audioRef && (
          <Button className="wd-chip pl-audio" onClick={playRealAudio}>
            <Volume2 size={18} aria-hidden="true" />
            Play clip
          </Button>
        )}
      </div>

      <div
        className="pl-tray"
        role="region"
        aria-label="Your sentence"
        data-correct={check.correct}
        data-wrong={wrongComplete}
      >
        <div className="pl-tray-tiles">
          {placed.map((tile) => (
            <Button
              key={tile.id}
              className="pl-tile pl-tile--placed"
              aria-label={`Remove ${tile.text}`}
              disabled={check.correct}
              onClick={() => removeTile(tile.id)}
            >
              <RubyText opts={tileDisplayOpts} readingMode={prefs.reading_mode}>
                <RubyWord lane={sentence.lane} word={{ id: tile.id, text: tile.text, syllables: tile.syllables }} />
              </RubyText>
            </Button>
          ))}
          {Array.from({ length: emptySlots }, (_, slotIdx) => (
            <span key={`slot-${slotIdx}`} className="pl-slot" aria-hidden="true" />
          ))}
        </div>

        {!check.correct && (
          <div className="pl-tray-foot">
            <span className="pl-tray-hint" role="status">
              {wrongComplete
                ? "Not quite — tap a tile to move it back."
                : placed.length === 0
                  ? "Tap the tiles below in order."
                  : `${placed.length} of ${tileRound.target.length} placed`}
            </span>
            {placed.length > 0 && (
              <Button className="wd-link pl-clear" onClick={() => setPlaced([])}>
                <RotateCcw size={14} aria-hidden="true" />
                Clear
              </Button>
            )}
          </div>
        )}
      </div>

      {!check.correct && (
        <div className="pl-bank" role="region" aria-label="Word tiles">
          {tileRound.tiles.map((tile) => {
            const used = usedIds.has(tile.id);
            return (
              <Button
                key={tile.id}
                className="pl-tile pl-tile--bank"
                data-used={used}
                data-distractor={tile.isDistractor ? "true" : undefined}
                disabled={used || placed.length >= tileRound.target.length}
                aria-label={used ? `${tile.text} placed` : `Add ${tile.text}`}
                onClick={() => placeTile(tile)}
              >
                <RubyText opts={tileDisplayOpts} readingMode={prefs.reading_mode}>
                  <RubyWord lane={sentence.lane} word={{ id: tile.id, text: tile.text, syllables: tile.syllables }} />
                </RubyText>
              </Button>
            );
          })}
        </div>
      )}

      {check.correct && (
        <div className="pl-celebrate" role="status" data-testid="sentence-builder-celebrate">
          <Avatar id={companion} mood="cheer" size={72} label="Cheering companion" />
          <div className="pl-celebrate-copy">
            <p className="pl-cheer">
              <Sparkles size={16} aria-hidden="true" />
              {cheerText}
            </p>
            <p className="pl-dim" lang={sentence.lane === "cantonese" ? "zh-HK" : "zh-TW"}>{sentence.text}</p>
          </div>
          <div className="pl-celebrate-actions">
            {shadowReq && (
              <Button className="wd-chip pl-say" onClick={() => onShadow(shadowReq)}>
                <Mic size={18} aria-hidden="true" />
                Now say it aloud
              </Button>
            )}
            <Button className="sf-btn pl-next" onClick={nextSentence}>
              {index + 1 >= deck.length ? "Finish" : "Next"}
              <ArrowRight size={18} aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
