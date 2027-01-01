import { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Check } from "lucide-react";
import type { ReadingMode } from "../../../src/contracts/words.ts";
import { shuffled, type StudyItem } from "./session";

interface MatchPairsProps {
  items: readonly StudyItem[];
  readingMode: ReadingMode;
  onDone: () => void;
}

export function MatchPairs({ items, readingMode, onDone }: MatchPairsProps) {
  const [matched, setMatched] = useState<string[]>([]);
  const [picked, setPicked] = useState<{ side: "word" | "meaning"; id: string } | null>(null);
  const [wrong, setWrong] = useState<string[]>([]);
  const seed = items.map((item) => item.card.id).join();

  const pick = (side: "word" | "meaning", id: string) => {
    setWrong([]);
    if (!picked || picked.side === side) {
      setPicked({ side, id });
      return;
    }
    if (picked.id === id) setMatched((current) => [...current, id]);
    else setWrong([`${picked.side}:${picked.id}`, `${side}:${id}`]);
    setPicked(null);
  };

  const label = (item: StudyItem) => (readingMode === "reading" && item.reading ? item.reading : item.text);
  const column = (side: "word" | "meaning") => (
    <div className="wd-column">
      {shuffled(items, `${side}${seed}`)
        .filter((item) => !matched.includes(item.card.id))
        .map((item) => (
          <Button
            key={item.card.id}
            className="wd-tile"
            aria-pressed={picked?.side === side && picked.id === item.card.id}
            data-wrong={wrong.includes(`${side}:${item.card.id}`)}
            onClick={() => pick(side, item.card.id)}
          >
            {side === "word" ? label(item) : item.card.english}
          </Button>
        ))}
    </div>
  );

  return (
    <section className="wd-match" aria-label="Match the pairs">
      <h2>Match the pairs</h2>
      {matched.map((id) => {
        const item = items.find((entry) => entry.card.id === id)!;
        return (
          <p key={id} className="wd-pill">
            <strong>{label(item)}</strong>
            <span>{item.card.english}</span>
            <Check size={18} aria-label="matched" />
          </p>
        );
      })}
      <div className="wd-grid">
        {column("word")}
        {column("meaning")}
      </div>
      <Button className={matched.length === items.length ? "sf-btn" : "wd-link"} onClick={onDone}>
        {matched.length === items.length ? "Finish" : "Skip matching"}
      </Button>
    </section>
  );
}
