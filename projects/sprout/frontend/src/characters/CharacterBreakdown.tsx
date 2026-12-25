import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Button } from "@ui-sdk/react/button";
import { hanOf, type LaneType, type LexEntry, type WatchSyllableV3 } from "../../../src/contracts/watch.ts";
import type { DisplayOpts, ReadingMode } from "../../../src/contracts/words.ts";
import type { Graph } from "../graph/model";
import { toneColor } from "../tone/palette";
import type { CharEntry } from "./data";
import { loadCharacterData, parseTone, peekCharacterData, relatedWordsForChar, type RelatedWord } from "./lookup";
import "./characters.css";

export interface CharacterBreakdownProps {
  text: string;
  lane: LaneType;
  opts: DisplayOpts;
  readingMode?: ReadingMode;
  syllables?: readonly Pick<WatchSyllableV3, "char" | "reading" | "tone">[];
  lexChars?: LexEntry["chars"];
  graph?: Graph;
  savedWords?: readonly { text: string; reading?: string; gloss?: string }[];
  variant?: "popover" | "paper";
  onSelectNode?: (nodeId: string) => void;
}

interface ResolvedChar {
  char: string;
  entry: CharEntry | undefined;
  primaryReading: string;
  primaryTone: number;
  secondaryLane: LaneType;
  secondaryReading: string;
  secondaryTone: number;
  gloss: string;
  alsoIn: RelatedWord[];
}

function uniqueHanChars(text: string, lexChars?: LexEntry["chars"]): string[] {
  const fromText = Array.from(hanOf(text));
  if (fromText.length > 0) return fromText;
  return (lexChars ?? []).map((item) => item.char);
}

export function CharacterBreakdown({
  text,
  lane,
  opts,
  readingMode = "both",
  syllables,
  lexChars,
  graph,
  savedWords,
  variant = "paper",
  onSelectNode,
}: CharacterBreakdownProps) {
  const [data, setData] = useState<ReadonlyMap<string, CharEntry> | null>(peekCharacterData);

  useEffect(() => {
    if (data) return;
    let alive = true;
    void loadCharacterData().then((loaded) => {
      if (alive) setData(loaded);
    });
    return () => {
      alive = false;
    };
  }, [data]);

  const rows = useMemo<ResolvedChar[]>(() => {
    const chars = uniqueHanChars(text, lexChars);
    const otherLane: LaneType = lane === "cantonese" ? "mandarin" : "cantonese";
    return chars.map((char, index) => {
      const entry = data?.get(char);
      const lexPart = lexChars?.[index]?.char === char ? lexChars[index] : lexChars?.find((item) => item.char === char);
      const syl = syllables?.[index]?.char === char ? syllables[index] : syllables?.find((item) => item.char === char);
      const primaryEntry = entry ? (lane === "cantonese" ? entry.canto : entry.mando) : undefined;
      const secondaryEntry = entry ? (otherLane === "cantonese" ? entry.canto : entry.mando) : undefined;

      const primaryReading = syl?.reading || lexPart?.reading || primaryEntry?.reading || "";
      const primaryTone = syl?.tone ?? (primaryReading ? parseTone(lane, primaryReading) : (primaryEntry?.tone ?? 1));
      const secondaryReading = secondaryEntry?.reading ?? "";
      const secondaryTone = secondaryEntry?.tone ?? (otherLane === "cantonese" ? 1 : 5);
      const gloss = lexPart?.gloss || entry?.gloss || "";

      const alsoIn = relatedWordsForChar(char, {
        lane,
        graph,
        excludeWord: text,
        extraWords: lexPart?.alsoIn ?? [],
        savedWords,
        limit: variant === "popover" ? 5 : 6,
      });

      return {
        char,
        entry,
        primaryReading,
        primaryTone,
        secondaryLane: otherLane,
        secondaryReading,
        secondaryTone,
        gloss,
        alsoIn,
      };
    });
  }, [text, lane, syllables, lexChars, graph, savedWords, data, variant]);

  if (rows.length === 0) return null;

  const toneOn = opts.color === "tone";
  const showReadings = readingMode !== "hanzi";

  return (
    <ul className="ch-list" data-variant={variant} data-tone-color={toneOn} aria-label={`Characters in ${text}`}>
      {rows.map((row, index) => (
        <li key={`${row.char}-${index}`} className="ch-card">
          <div className="ch-glyph-col">
            <span className="ch-glyph" lang={lane === "cantonese" ? "zh-HK" : "zh-TW"}>{row.char}</span>
            {row.entry && (
              <span className="ch-radical" title={`Radical ${row.entry.radical} (${row.entry.radicalMeaning})`}>
                <span className="ch-rad-char" lang="zh-Hant">{row.entry.radical}</span>
                <span>{row.entry.radicalMeaning}</span>
              </span>
            )}
          </div>

          <div className="ch-body">
            <div className="ch-top">
              {showReadings && (
                <div className="ch-readings">
                  {row.primaryReading && (
                    <span
                      className="ch-reading ch-reading--primary"
                      style={{ "--ch-tone": toneOn ? toneColor(lane, row.primaryTone) : "var(--dim)" } as CSSProperties}
                    >
                      {row.primaryReading}
                    </span>
                  )}
                  {row.secondaryReading && (
                    <span
                      className="ch-reading ch-reading--alt"
                      aria-label={`${row.secondaryLane === "mandarin" ? "Mandarin" : "Cantonese"} ${row.secondaryReading}`}
                      style={{ "--ch-tone": toneOn ? toneColor(row.secondaryLane, row.secondaryTone) : "var(--dim)" } as CSSProperties}
                    >
                      <small>{row.secondaryLane === "mandarin" ? "TW" : "HK"}</small>
                      {row.secondaryReading}
                    </span>
                  )}
                </div>
              )}
              {row.gloss && <span className="ch-gloss">{row.gloss}</span>}
            </div>

            {row.entry?.hint && <p className="ch-hint">{row.entry.hint}</p>}

            {row.alsoIn.length > 0 && (
              <div className="ch-also">
                <span className="ch-also-label">Also in </span>
                <span className="ch-chips">
                  {row.alsoIn.map((item, idx) => (
                    <span key={`${item.label}-${idx}`} className="ch-chip-wrap">
                      {idx > 0 ? " " : ""}
                      {onSelectNode && item.nodeId ? (
                        <Button
                          className="ch-chip ch-chip--link"
                          title={item.gloss ? `${item.reading} · ${item.gloss}` : item.reading || item.label}
                          onClick={() => onSelectNode(item.nodeId!)}
                        >
                          {item.label}
                        </Button>
                      ) : (
                        <span
                          className="ch-chip"
                          title={item.gloss ? `${item.reading} · ${item.gloss}` : item.reading || item.label}
                        >
                          {item.label}
                        </span>
                      )}
                    </span>
                  ))}
                </span>
              </div>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
