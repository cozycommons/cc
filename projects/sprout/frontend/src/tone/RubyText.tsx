import type { ReactNode } from "react";
import type { LaneType, WatchSyllableV3 } from "../../../src/contracts/watch.ts";
import type { DisplayOpts, ReadingMode } from "../../../src/contracts/words.ts";
import { langTag } from "../languages";
import { ContourSvg } from "./ContourSvg";
import { toneColor } from "./palette";

export interface RubyWordData {
  id: string;
  text: string;
  syllables: readonly Pick<WatchSyllableV3, "char" | "reading" | "tone">[];
}

interface RubyTextProps {
  opts: DisplayOpts;
  readingMode: ReadingMode;
  children: ReactNode;
}

export function RubyText({ opts, readingMode, children }: RubyTextProps) {
  return (
    <div
      className="tn-text"
      data-reading={readingMode}
      data-color={opts.color}
      data-contours={opts.contours}
      data-underlines={opts.wordUnderlines}
      data-thin={opts.thinHanzi}
      data-step={opts.textStep}
    >
      {children}
    </div>
  );
}

export function RubyWord({ lane, word }: { lane: LaneType; word: RubyWordData }) {
  return (
    <span className="tn-word" data-multi={word.syllables.length > 1}>
      {word.syllables.length === 0 ? (
        <span className="tn-syllable">
          <span className="tn-reading" />
          <span className="tn-mark" />
          <span className="tn-char" data-latin="true">{word.text}</span>
        </span>
      ) : (
        word.syllables.map((syllable, index) => (
          <span key={index} className="tn-syllable">
            <span className="tn-reading" style={{ "--tone": toneColor(lane, syllable.tone) } as React.CSSProperties}>
              {syllable.reading}
            </span>
            <span className="tn-mark">
              <ContourSvg lane={lane} tone={syllable.tone} />
            </span>
            <span className="tn-char" lang={langTag(lane)}>{syllable.char}</span>
          </span>
        ))
      )}
    </span>
  );
}

export function lineSegments<Word extends RubyWordData>(text: string, words: readonly Word[]): (string | Word)[] {
  const segments: (string | Word)[] = [];
  let cursor = 0;
  for (const word of words) {
    const start = text.indexOf(word.text, cursor);
    if (start === -1) continue;
    if (start > cursor) segments.push(text.slice(cursor, start));
    segments.push(word);
    cursor = start + word.text.length;
  }
  if (cursor < text.length) segments.push(text.slice(cursor));
  return segments;
}
