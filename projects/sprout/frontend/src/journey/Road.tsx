import type { CSSProperties, ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";
import { Check, SkipForward } from "lucide-react";
import type { AvatarId } from "../../../src/contracts/table.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { Avatar } from "../Avatar";
import { chapters, type StopProgress, type StopState } from "./stops";

export const stateNames: Record<StopState, string> = {
  done: "Done",
  known: "You know this",
  skipped: "Skipped",
  active: "Start here",
  upcoming: "Up next",
};

const BANNER = 92;
const ROW = 124;
const sides = [29, 70, 33, 73, 28, 68, 32, 72, 29, 71, 33, 70];

interface Place {
  x: number;
  y: number;
}

const places: Place[] = [];
const banners: number[] = [];
let bottom = 0;
for (const chapter of chapters) {
  banners.push(bottom);
  bottom += BANNER;
  for (const _ of chapter.stops) {
    places.push({ x: sides[places.length], y: bottom + ROW / 2 });
    bottom += ROW;
  }
}

function segment(from: Place, to: Place): string {
  const reach = (to.y - from.y) * 0.55;
  return `M${from.x} ${from.y} C${from.x} ${from.y + reach} ${to.x} ${to.y - reach} ${to.x} ${to.y}`;
}

export function StopStone({ progress, lane, children }: { progress: StopProgress; lane: LaneType; children?: ReactNode }) {
  const { stop, state, share } = progress;
  const { mark } = stop[lane];
  return (
    <span className="jn-stone" data-state={state} aria-hidden="true">
      <svg viewBox="0 0 80 80">
        <circle className="jn-ring" cx="40" cy="40" r="37" />
        {share > 0 && <circle className="jn-ring-fill" cx="40" cy="40" r="37" pathLength="1" strokeDasharray={`${share} 1`} />}
      </svg>
      <span className="jn-mark" data-length={Array.from(mark).length} lang={lane === "cantonese" ? "zh-HK" : "zh-TW"}>{mark}</span>
      {(state === "done" || state === "known") && <span className="jn-badge"><Check size={14} strokeWidth={3} /></span>}
      {state === "skipped" && <span className="jn-badge"><SkipForward size={12} /></span>}
      {children}
    </span>
  );
}

interface RoadProps {
  lane: LaneType;
  journey: readonly StopProgress[];
  companion: AvatarId;
  cheering: boolean;
  onOpen: (stopId: string) => void;
}

export function Road({ lane, journey, companion, cheering, onOpen }: RoadProps) {
  const active = journey.findIndex((progress) => progress.state === "active");
  const reached = active === -1 ? journey.length - 1 : active;
  let index = 0;
  return (
    <div className="jn-road" style={{ height: bottom }}>
      <svg className="jn-path" viewBox={`0 0 100 ${bottom}`} preserveAspectRatio="none" aria-hidden="true">
        {places.slice(1).map((place, n) => (
          <path key={n} data-done={n < reached} d={segment(places[n], place)} />
        ))}
      </svg>
      {chapters.map((chapter, c) => (
        <section key={chapter.title} aria-labelledby={`jn-chapter-${c}`}>
          <header className="jn-banner" style={{ top: banners[c] }}>
            <h3 id={`jn-chapter-${c}`}>
              <small>Chapter {c + 1}</small> {chapter.title}
            </h3>
            <p lang={lane === "cantonese" ? "zh-HK" : "zh-TW"}>{chapter[lane]}</p>
          </header>
          <ol>
            {chapter.stops.map((stop) => {
              const progress = journey[index];
              const { x, y } = places[index];
              index += 1;
              const { state, number } = progress;
              return (
                <li
                  key={stop.id}
                  data-side={x < 50 ? "left" : "right"}
                  data-state={state}
                  style={{ "--x": `${x}%`, "--y": `${y}px` } as CSSProperties}
                >
                  <Button
                    className="jn-stop"
                    aria-label={`Stop ${number}, ${stop.title}, ${stop[lane].label}. ${stateNames[state]}, about ${stop.minutes} minutes`}
                    onClick={() => onOpen(stop.id)}
                  >
                    <StopStone progress={progress} lane={lane} />
                    <span className="jn-label">
                      <strong>{stop.title}</strong>
                      <span>
                        {state === "upcoming" || state === "active" ? `~${stop.minutes} min` : stateNames[state]}
                      </span>
                    </span>
                  </Button>
                  {state === "active" && (
                    <span className="jn-traveler">
                      <Avatar id={companion} size={56} mood={cheering ? "cheer" : "idle"} />
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}
