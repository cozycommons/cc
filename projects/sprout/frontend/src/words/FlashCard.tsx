import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";
import { Mic, Volume2 } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import type { ReadingMode } from "../../../src/contracts/words.ts";
import type { Turn } from "./session";

export type CardFront = "word" | "meaning" | "sound";

const SWIPE_PX = 80;

export function highlight(line: string, word: string): ReactNode {
  const at = word ? line.indexOf(word) : -1;
  if (at < 0) return line;
  return (
    <>
      {line.slice(0, at)}
      <mark className="wd-target">{word}</mark>
      {line.slice(at + word.length)}
    </>
  );
}

interface FlashCardProps {
  turn: Turn;
  front: CardFront;
  readingMode: ReadingMode;
  bridgeVisible: boolean;
  courseRefs: CourseRef[];
  busy: boolean;
  onPlay: () => void;
  onGrade: (rating: 1 | 3, hint: boolean) => void;
  onSay: ((recall: boolean) => void) | null;
  onSaveTrick: (memoryTrick: string) => Promise<void>;
  onOpenClip: (() => void) | null;
  onOpenCourse: (ref: CourseRef) => void;
}

export function FlashCard({
  turn,
  front,
  readingMode,
  bridgeVisible,
  courseRefs,
  busy,
  onPlay,
  onGrade,
  onSay,
  onSaveTrick,
  onOpenClip,
  onOpenCourse,
}: FlashCardProps) {
  const { item, again } = turn;
  const { saved, card } = item;
  const [flipped, setFlipped] = useState(false);
  const [hinted, setHinted] = useState(false);
  const [drag, setDrag] = useState(0);
  const [trick, setTrick] = useState(saved?.memory_trick ?? "");
  const [trickSaved, setTrickSaved] = useState(true);
  const startX = useRef<number | null>(null);

  const system = item.lane === "cantonese" ? "Jyutping" : "Pinyin";
  const readingFirst = readingMode === "reading" && item.reading !== "";
  const script = readingFirst ? item.reading : item.text;
  const canHint = item.reading !== "" && !(front === "word" && readingFirst);
  const playLabel = saved?.clip_audio_ref ? "Play clip" : "Play (device voice)";

  const flip = () => {
    setFlipped(true);
    onPlay();
  };

  const pointerDown = (event: ReactPointerEvent) => {
    if (!flipped || busy || (event.target as Element).closest("button, textarea, a")) return;
    startX.current = event.clientX;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const pointerMove = (event: ReactPointerEvent) => {
    if (startX.current !== null) setDrag(event.clientX - startX.current);
  };
  const pointerEnd = (event: ReactPointerEvent) => {
    if (startX.current === null) return;
    const moved = event.type === "pointerup" ? event.clientX - startX.current : 0;
    startX.current = null;
    setDrag(0);
    if (Math.abs(moved) >= SWIPE_PX) onGrade(moved > 0 ? 3 : 1, hinted);
  };

  return (
    <div className="wd-stage">
      {again && <p className="wd-again">One more look. Tap to flip</p>}
      <div
        className="wd-card"
        data-flipped={flipped}
        data-lean={Math.abs(drag) < SWIPE_PX ? undefined : drag > 0 ? "got" : "again"}
        style={drag ? { transform: `translateX(${drag}px) rotate(${drag / 24}deg)`, transition: "none" } : undefined}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerEnd}
        onPointerCancel={pointerEnd}
      >
        <div className="wd-card-inner">
          <div className="wd-face wd-front" inert={flipped}>
            <Button className="wd-flip" onClick={flip}>
              {front === "word" && <span className="wd-hanzi" data-script={readingFirst ? "reading" : "hanzi"}>{script}</span>}
              {front === "meaning" && <span className="wd-meaning">{card.english}</span>}
              {front === "sound" && <span className="wd-meaning">What did you hear?</span>}
              <span className="wd-tap">Tap to flip</span>
            </Button>
            <div className="wd-row">
              {front === "sound" && (
                <Button className="wd-chip" onClick={onPlay}>
                  <Volume2 size={18} aria-hidden="true" /> {playLabel}
                </Button>
              )}
              {canHint && !hinted && (
                <Button className="wd-chip" onClick={() => setHinted(true)}>
                  Show {system}
                </Button>
              )}
              {onSay && front !== "sound" && (
                <Button className="wd-chip" onClick={() => onSay(true)}>
                  Say it <Mic size={18} aria-hidden="true" />
                </Button>
              )}
            </div>
            {hinted && (
              <p className="wd-hint" role="status">
                <strong>{item.reading}</strong>
                {system} counts as a hint: this one comes back sooner
              </p>
            )}
          </div>

          <div className="wd-face wd-back" inert={!flipped}>
            {flipped && (
              <>
                <p className="wd-hanzi" data-script={readingFirst ? "reading" : "hanzi"}>{script}</p>
                {readingMode === "both" && item.reading && <p className="wd-reading">{item.reading}</p>}
                <p className="wd-meaning">{card.english}</p>
                {saved?.line_text && (
                  <div className="wd-source">
                    {readingMode !== "reading" && <p lang="zh-Hant">{highlight(saved.line_text, saved.word)}</p>}
                    <p className="wd-dim">{saved.line_english}</p>
                  </div>
                )}
                <Button className="wd-chip" onClick={onPlay}>
                  <Volume2 size={18} aria-hidden="true" /> {playLabel}
                </Button>
                {bridgeVisible && item.bridge && (
                  <p className="wd-dim">
                    {item.lane === "cantonese" ? "Taiwan Mandarin" : "HK Cantonese"}: {item.bridge}
                  </p>
                )}
                {card.bridge_note && <p className="wd-dim">{card.bridge_note}</p>}
                {saved && (
                  <div className="wd-trick">
                    <label htmlFor={`trick-${card.id}`}>Memory trick</label>
                    <textarea
                      id={`trick-${card.id}`}
                      rows={2}
                      maxLength={500}
                      value={trick}
                      placeholder="Add a memory trick"
                      onChange={(event) => {
                        setTrick(event.target.value);
                        setTrickSaved(false);
                      }}
                      onBlur={() => {
                        if (trickSaved) return;
                        void onSaveTrick(trick).then(
                          () => setTrickSaved(true),
                          () => undefined,
                        );
                      }}
                    />
                  </div>
                )}
                <div className="wd-row">
                  {onOpenClip && (
                    <Button className="wd-link" onClick={onOpenClip}>
                      Watch the clip
                    </Button>
                  )}
                  {courseRefs.slice(0, 1).map((ref) => (
                    <Button key={ref.lessonId} className="wd-link" onClick={() => onOpenCourse(ref)}>
                      Learn more in original course
                    </Button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {flipped && (
        <div className="wd-grades" role="group" aria-label="Grade recall">
          <Button className="wd-grade" data-grade="again" disabled={busy} onClick={() => onGrade(1, hinted)}>
            Again
          </Button>
          {onSay && (
            <Button className="wd-grade" data-grade="say" onClick={() => onSay(false)}>
              Say it <Mic size={18} aria-hidden="true" />
            </Button>
          )}
          <Button className="wd-grade" data-grade="got" disabled={busy} onClick={() => onGrade(3, hinted)}>
            Got it
          </Button>
        </div>
      )}
    </div>
  );
}
