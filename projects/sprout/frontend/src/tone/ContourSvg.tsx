import type { LaneType } from "../../../src/contracts/watch.ts";
import { toneColor, toneInfo } from "./palette";

interface ContourSvgProps {
  lane: LaneType;
  tone: number;
  size?: "ruby" | "legend";
}

const WIDTH = 32;
const y = (level: number) => 2 + (5 - level) * 4;

export function ContourSvg({ lane, tone, size = "ruby" }: ContourSvgProps) {
  const info = toneInfo(lane, tone);
  if (!info) return null;
  const { chao } = info;
  const x = (index: number) => 4 + (index * (WIDTH - 8)) / Math.max(1, chao.length - 1);
  return (
    <svg className="tn-contour" data-size={size} viewBox={`0 0 ${WIDTH} 20`} aria-hidden="true" focusable="false">
      {size === "legend" &&
        [1, 2, 3, 4, 5].map((level) => <line key={level} className="tn-grid" x1="0" x2={WIDTH} y1={y(level)} y2={y(level)} />)}
      {chao.length === 1 ? (
        <circle cx={WIDTH / 2} cy={y(chao[0])} r="3" fill={toneColor(lane, tone)} />
      ) : (
        <polyline
          points={chao.map((level, index) => `${x(index)},${y(level)}`).join(" ")}
          fill="none"
          stroke={toneColor(lane, tone)}
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
