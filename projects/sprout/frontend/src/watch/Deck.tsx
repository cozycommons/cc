import { memo, useLayoutEffect, useRef } from "react";
import type { WatchClipV3, WatchLineV3, WatchWordV3 } from "../../../src/contracts/watch.ts";
import type { DisplayOpts, ReadingMode } from "../../../src/contracts/words.ts";
import { lineSegments, RubyText, RubyWord } from "../tone/RubyText";
import type { Cue } from "./cues";

interface DeckProps {
  clip: WatchClipV3;
  cue: Cue;
  opts: DisplayOpts;
  readingMode: ReadingMode;
  pickedId: string | null;
  onWord: (line: WatchLineV3, word: WatchWordV3) => void;
}

type Position = "prev" | "active" | "next";

interface Chunk {
  before: string;
  word: WatchWordV3 | null;
  after: string;
}

function chunksOf(line: WatchLineV3): Chunk[] {
  const chunks: Chunk[] = [];
  for (const segment of lineSegments(line.text, line.words)) {
    const last = chunks.at(-1);
    if (typeof segment !== "string") {
      if (last && !last.word) last.word = segment;
      else chunks.push({ before: "", word: segment, after: "" });
    } else if (last) last.after += segment.trim();
    else chunks.push({ before: segment.trim(), word: null, after: "" });
  }
  return chunks;
}

interface LineProps extends Pick<DeckProps, "opts" | "readingMode" | "pickedId" | "onWord"> {
  clip: WatchClipV3;
  line: WatchLineV3;
  position: Position;
  litThrough: number;
}

const Line = memo(function Line({ clip, line, position, litThrough, opts, readingMode, pickedId, onWord }: LineProps) {
  return (
    <div className="wt-line" data-position={position} data-line={line.id} aria-current={position === "active" || undefined}>
      <RubyText opts={opts} readingMode={readingMode}>
        {chunksOf(line).map(({ before, word, after }) => (
          <span key={word?.id ?? "text"} className="wt-chunk">
            {before && <span className="wt-punct">{before}</span>}
            {word && (
              <button
                type="button"
                className="wt-word"
                data-word={word.id}
                data-lit={position !== "active" || opts.wholeLineLit || line.words.indexOf(word) <= litThrough}
                data-now={(position === "active" && !opts.wholeLineLit && line.words[litThrough] === word) || undefined}
                data-picked={word.id === pickedId || undefined}
                aria-label={word.text}
                onClick={() => onWord(line, word)}
              >
                <RubyWord lane={clip.lane} word={word} />
              </button>
            )}
            {after && <span className="wt-punct">{after}</span>}
          </span>
        ))}
      </RubyText>
      {position === "active" && (
        <p className="wt-english">
          {line.english}
          {line.englishSource === "ai" && <abbr className="wt-ai" title="AI translation">AI</abbr>}
        </p>
      )}
    </div>
  );
});

const fits = [1, 0.86, 0.74, 0.62];

export function Deck({ clip, cue, opts, readingMode, pickedId, onWord }: DeckProps) {
  const deck = useRef<HTMLDivElement>(null);
  const active = clip.lines[cue.line];
  const rows: [Position, WatchLineV3 | undefined][] = [
    ["prev", clip.lines[cue.line - 1]],
    ["active", active],
    ["next", clip.lines[cue.line + 1]],
  ];

  useLayoutEffect(() => {
    const element = deck.current;
    if (!element) return;
    const fit = () => {
      const card = element.querySelector<HTMLElement>('[data-position="active"]');
      if (!card) return;
      for (const scale of fits) {
        element.style.setProperty("--wt-fit", String(scale));
        if (card.offsetHeight <= element.clientHeight) break;
      }
      for (const slot of element.querySelectorAll<HTMLElement>(".wt-slot")) {
        const row = slot.querySelector<HTMLElement>(".wt-chunk")?.offsetHeight ?? 0;
        slot.toggleAttribute("data-cut", slot.clientHeight < row);
      }
    };
    fit();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [active.id, opts.textStep, opts.contours]);

  return (
    <div ref={deck} className="wt-deck">
      <div className="wt-lines">
        {rows.map(([position, line]) => (
          <div key={line?.id ?? position} className="wt-slot" data-slot-position={position}>
            {line && (
              <Line
                clip={clip}
                line={line}
                position={position}
                litThrough={position === "active" ? cue.word : -1}
                opts={opts}
                readingMode={readingMode}
                pickedId={pickedId}
                onWord={onWord}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
