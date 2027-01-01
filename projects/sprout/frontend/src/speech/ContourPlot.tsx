import { CONTOUR_POINTS, type ContourScore } from "../../../src/contracts/speech.ts";

const COLUMN = 48;
const GAP = 8;
const HEIGHT = 116;
const PAD = 10;
const PER_ROW = 8;

function paths(values: readonly (number | null)[], x: (i: number) => number, y: (st: number) => number): string {
  let pen = "M";
  return values
    .map((value, i) => {
      if (value === null) {
        pen = "M";
        return "";
      }
      const point = `${pen}${x(i).toFixed(1)},${y(value).toFixed(1)}`;
      pen = "L";
      return point;
    })
    .join("");
}

export function ContourPlot({ contour, chars }: { contour: ContourScore; chars: readonly string[] }) {
  const { syllables } = contour;
  const heights = syllables.flatMap((row) => [...row.learnerSt, ...row.referenceSt]).filter((st) => st !== null);
  const low = Math.min(-5, ...heights);
  const high = Math.max(5, ...heights);
  const y = (st: number) => PAD + ((high - st) / (high - low)) * (HEIGHT - PAD * 2);
  const columns = Math.min(PER_ROW, syllables.length);
  const rows = Array.from({ length: Math.ceil(syllables.length / PER_ROW) }, (_, row) =>
    syllables.slice(row * PER_ROW, (row + 1) * PER_ROW),
  );
  return (
    <figure className="sh-plot">
      <figcaption>
        <span data-line="you">You</span>
        <span data-line="target">Target</span>
      </figcaption>
      {rows.map((row, r) => (
        <svg
          key={r}
          viewBox={`0 0 ${columns * COLUMN} ${HEIGHT + 24}`}
          style={{ maxWidth: `${columns * COLUMN * 1.4}px` }}
          role="img"
          aria-label={`Your pitch over the target pitch for ${row.map(({ index }) => chars[index]).join("")}`}
        >
          {row.map(({ index, learnerSt, referenceSt }, column) => {
            const left = column * COLUMN + GAP / 2;
            const x = (i: number) => left + 4 + (i / (CONTOUR_POINTS - 1)) * (COLUMN - GAP - 8);
            return (
              <g key={index}>
                <rect className="sh-plot-bed" x={left} y="0" width={COLUMN - GAP} height={HEIGHT} rx="8" />
                <path className="sh-plot-target" d={paths(referenceSt, x, y)} />
                <path className="sh-plot-you" d={paths(learnerSt, x, y)} />
                <text x={left + (COLUMN - GAP) / 2} y={HEIGHT + 19} textAnchor="middle">{chars[index]}</text>
              </g>
            );
          })}
        </svg>
      ))}
    </figure>
  );
}
