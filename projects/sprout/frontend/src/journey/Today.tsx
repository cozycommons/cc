import { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Check, Lightbulb, MessageCircle, Play, Quote } from "lucide-react";
import type { AvatarId, TableDetail } from "../../../src/contracts/table.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { Bubble, greeting, praise } from "../critters/Bubble";
import { Critter } from "../critters/Critter";
import { Scene } from "../critters/Scene";
import { dishName } from "../table/bites";
import type { Playing } from "../table/useTable";
import type { StopProgress } from "./stops";

const WAVE_MS = 3_800;
const places: Record<LaneType, string> = { cantonese: "Hong Kong Cantonese", mandarin: "Taiwan Mandarin" };
const icons = { Watch: Play, Phrase: Quote, Culture: Lightbulb, Reply: MessageCircle };

interface TodayProps {
  lane: LaneType;
  day: TableDetail | null;
  mine: string;
  stop: StopProgress | null;
  companion: AvatarId;
  peek: (slot: number) => Playing | null;
  onPlay: (slot: number) => void;
  onOpenStop: (stopId: string) => void;
  onOpenGraph: () => void;
}

export function Today({ lane, day, mine, stop, companion, peek, onPlay, onOpenStop, onOpenGraph }: TodayProps) {
  const done = new Set(day?.completions.filter((entry) => entry.userId === mine).map((entry) => entry.slot));
  const bites = [1, 2, 3].map((slot) => {
    const bite = day ? peek(slot)?.bite : undefined;
    const name = dishName(slot, bite);
    return { name, slot, Icon: icons[name], done: done.has(slot), bite };
  });
  const next = bites.find((entry) => !entry.done);
  const remaining = bites.filter((entry) => !entry.done).length;
  const lang = lane === "cantonese" ? "zh-HK" : "zh-TW";
  const focus = !next ? stop : null;

  const [waving, setWaving] = useState(true);

  useEffect(() => {
    setWaving(true);
    const timer = setTimeout(() => setWaving(false), WAVE_MS);
    return () => clearTimeout(timer);
  }, [lane]);

  return (
    <section className="jn-today" aria-labelledby="jn-today">
      <div className="jn-stage">
        <Scene lane={lane} />
        <div className="jn-buddy" data-critter={companion}>
          <Bubble lane={lane} saying={next ? greeting(lane) : praise(lane)} />
          <Critter id={companion} mood={next ? (waving ? "wave" : "idle") : "cheer"} />
        </div>
      </div>
      <div className="jn-panel">
      <p className="jn-place">{places[lane]}</p>
      <p className="jn-eyebrow">{next ? `${done.size === 0 ? "Start here" : "Keep going"} · 3 min` : focus ? `Done for today · next, ${focus.stop.minutes} min` : "Done for today"}</p>
      <div className="jn-today-head">
        <div>
          <h2 id="jn-today">
            {focus ? (
              <>
                {focus.stop.title} <span lang={lang}>{focus.stop[lane].label}</span>
              </>
            ) : next ? (
              "Today's 3 bites"
            ) : (
              "You walked the whole road"
            )}
          </h2>
          <p>
            {focus
              ? focus.stop.blurb
              : next
                ? remaining === 3
                  ? "Three quick everyday phrases. Listen, learn and say one aloud."
                  : `${remaining} ${remaining === 1 ? "bite" : "bites"} left for today.`
                : "Pick any stop to say it again."}
          </p>
        </div>
      </div>
      <ol className="jn-bites" aria-label="Today's three bites">
        {bites.map(({ name, slot, Icon, done: finished, bite }) => (
          <li key={slot}>
            <Button
              className="jn-bite"
              data-done={finished}
              data-next={next?.slot === slot}
              disabled={!bite}
              aria-label={`${name}: ${bite?.title ?? "loading"}. ${finished ? "Finished" : "Not finished"}`}
              onClick={() => onPlay(slot)}
            >
              <span className="jn-bite-icon" aria-hidden="true">{finished ? <Check size={16} strokeWidth={3} /> : <Icon size={16} />}</span>
              <strong>{name}</strong>
              <span>{bite?.title ?? "Loading"}</span>
            </Button>
          </li>
        ))}
      </ol>
      {next ? (
        <Button className="sf-btn" disabled={!next.bite} onClick={() => onPlay(next.slot)}>
          {done.size === 0 ? "Start today" : `Continue with ${next.name}`}
        </Button>
      ) : focus ? (
        <Button className="sf-btn" onClick={() => onOpenStop(focus.stop.id)}>
          Next stop
        </Button>
      ) : (
        <Button className="sf-btn" onClick={onOpenGraph}>
          See your graph
        </Button>
      )}
      </div>
    </section>
  );
}
