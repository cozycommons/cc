import type { LaneType } from "../../../src/contracts/watch.ts";
import { ContourSvg } from "./ContourSvg";
import { toneColor, tones } from "./palette";

const examples: Record<LaneType, readonly string[]> = {
  cantonese: ["si1", "si2", "si3", "si4", "si5", "si6"],
  mandarin: ["mā", "má", "mǎ", "mà", "ma"],
};

export function ToneLegend({ lane }: { lane: LaneType }) {
  return (
    <ol className="tn-legend" aria-label={lane === "cantonese" ? "Cantonese tones" : "Mandarin tones"}>
      {tones[lane].map((info, index) => (
        <li key={info.tone}>
          <ContourSvg lane={lane} tone={info.tone} size="legend" />
          <strong style={{ color: toneColor(lane, info.tone) }}>{examples[lane][index]}</strong>
          <span>{info.name}</span>
        </li>
      ))}
    </ol>
  );
}
