import type { LaneType } from "../../../src/contracts/watch.ts";
import "./road.css";

interface ProgressPanelProps {
  lane: LaneType;
  lessons: number;
  words: number | null;
  reviews: number;
}

export function ProgressPanel({ lane, lessons, words, reviews }: ProgressPanelProps) {
  const numbers: [number, string][] = [
    [lessons, lessons === 1 ? "lesson finished" : "lessons finished"],
    [words ?? 0, `${lane === "cantonese" ? "Cantonese" : "Mandarin"} ${words === 1 ? "word" : "words"} learned`],
    [reviews, reviews === 1 ? "review done" : "reviews done"],
  ];
  const earned = numbers.filter(([count]) => count > 0);
  if (earned.length === 0) return null;
  return (
    <ul className="jr-numbers" aria-label="Your progress">
      {earned.map(([count, name]) => (
        <li key={name}>
          <strong>{count.toLocaleString()}</strong> {name}
        </li>
      ))}
    </ul>
  );
}
