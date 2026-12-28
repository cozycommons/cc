import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { StarterLanguage } from "../languages";
import { timeOfDayOf, type TimeOfDay } from "./timeOfDay";
import "./scene.css";

interface SceneIds {
  halo: string;
  sky: string;
  water: string;
  stageGlow: string;
}

const cloud = (
  <path d="M0 0c-14 0-16-17-3-19 2-16 26-19 32-5 9-8 25-1 23 11 12 0 13 13 1 13Z" />
);

const starSpots: [number, number, number, number][] = [
  [76, 54, 1.6, 0], [142, 86, 1.4, 0.8], [218, 68, 1.9, 1.4], [284, 92, 1.4, 2.1],
  [338, 66, 2.1, 0.4], [412, 80, 1.5, 1.7], [462, 62, 1.8, 2.6], [548, 76, 1.6, 1.1],
  [616, 60, 2, 0.3], [678, 90, 1.5, 1.9], [734, 68, 1.7, 2.4], [380, 114, 1.3, 0.9],
  [582, 112, 1.4, 1.5], [244, 118, 1.2, 2.2],
];

function Stars() {
  return (
    <g className="sc-stars">
      {starSpots.map(([x, y, r, delay]) => (
        <circle key={`${x}-${y}`} className="sc-star" cx={x} cy={y} r={r} fill="#fff7dc" style={{ animationDelay: `${delay}s` }} />
      ))}
    </g>
  );
}

function Celestial({ cx, cy, moonX }: { cx: number; cy: number; moonX: number }) {
  return (
    <>
      <g className="sc-sun">
        <circle cx={cx} cy={cy} r="68" fill="var(--sc-sun-glow)" opacity="0.34" />
        <circle cx={cx} cy={cy} r="44" fill="var(--sc-sun-glow)" opacity="0.58" />
        <circle cx={cx} cy={cy} r="27" fill="var(--sc-sun)" />
      </g>
      <g className="sc-moon">
        <circle cx={moonX} cy={cy - 10} r="48" fill="#d8e6ff" opacity="0.16" />
        <circle cx={moonX} cy={cy - 10} r="30" fill="#fff5cc" opacity="0.22" />
        <path
          d={`M${moonX + 8} ${cy - 30}a21 21 0 1 0 15 34 17 17 0 1 1-15-34Z`}
          fill="#fff5cc"
        />
      </g>
    </>
  );
}

function Skyline({
  blocks,
  fill,
  lit,
}: {
  blocks: [number, number, number][];
  fill: string;
  lit?: boolean;
}) {
  return (
    <g>
      {blocks.map(([x, width, height]) => (
        <g key={x}>
          <rect x={x} y={250 - height} width={width} height={height + 5} rx="2" fill={fill} />
          {lit && (
            <g className="sc-lit" fill="var(--sc-window)">
              {Array.from({ length: Math.floor((height - 12) / 13) }, (_, row) =>
                Array.from({ length: Math.floor((width - 6) / 9) }, (_, column) =>
                  (x + row * 3 + column * 5) % 4 === 0 ? null : (
                    <rect
                      key={`${row}-${column}`}
                      x={x + 5 + column * 9}
                      y={258 - height + row * 13}
                      width="4.5"
                      height="6"
                      rx="1"
                    />
                  ),
                ),
              )}
            </g>
          )}
        </g>
      ))}
    </g>
  );
}

const waves = (y: number, stroke: string, slow = false) => (
  <path
    className={slow ? "sc-waves sc-waves-slow" : "sc-waves"}
    d={`M-60 ${y}${"q10-6 20 0t20 0".repeat(24)}`}
    fill="none"
    stroke={stroke}
    strokeWidth="2.8"
    strokeLinecap="round"
    strokeDasharray="34 46"
  />
);

const bird = (x: number, y: number, scale: number, delay: number) => (
  <g key={`${x}-${y}`} transform={`translate(${x} ${y}) scale(${scale})`}>
    <path
      className="sc-bird"
      d="M-12 2q6-7 12-1 6-6 12 1"
      fill="none"
      stroke="var(--sc-bird)"
      strokeWidth="2.2"
      strokeLinecap="round"
      style={{ animationDelay: `${delay}s` }}
    />
  </g>
);

const lantern = (halo: string, x: number, y: number, size: number, delay: number) => (
  <g key={`${x}-${y}`} transform={`translate(${x} ${y}) scale(${size})`}>
    <g className="sc-lantern" style={{ animationDelay: `${delay}s` }}>
      <circle className="sc-lantern-halo" r="46" fill={`url(#${halo})`} />
      <path d="M-13 14c-5-20-3-31 4-34 6-3 13-3 18 0 7 3 9 14 4 34-8 4-18 4-26 0Z" fill="#f4743b" stroke="#b8431c" strokeWidth="2" />
      <ellipse cy="10" rx="8.5" ry="5.5" fill="#ffe7a6" />
      <ellipse cy="12" rx="4.5" ry="2.8" fill="#fff9db" />
      <path d="M-5 13c-3-14-2-26 1-32M5 13c3-14 2-26-1-32" stroke="#ffa76b" strokeWidth="2" fill="none" />
    </g>
  </g>
);

const reflections: [number, number, string][] = [
  [180, 24, "#ffd58a"], [252, 30, "#ffb870"], [312, 22, "#ffd58a"],
  [374, 34, "#7be6ff"], [452, 28, "#ff9975"], [530, 36, "#ffd58a"],
  [608, 22, "#7be6ff"], [668, 26, "#ffd58a"],
];

const fireflySpots: [number, number, number][] = [
  [182, 294, 0], [248, 318, 0.9], [312, 286, 1.7], [386, 326, 0.4],
  [456, 298, 2.2], [534, 320, 1.2], [612, 296, 0.6], [674, 314, 1.9],
];

function hongKong(ids: SceneIds): ReactNode {
  return (
    <>
      <defs>
        <linearGradient id={ids.sky} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--sc-sky-top)" />
          <stop offset="56%" stopColor="var(--sc-sky-mid)" />
          <stop offset="100%" stopColor="var(--sc-sky-low)" />
        </linearGradient>
        <linearGradient id={ids.water} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--sc-water-top)" />
          <stop offset="100%" stopColor="var(--sc-water-deep)" />
        </linearGradient>
        <radialGradient id={ids.stageGlow} cx="0.64" cy="0.62" r="0.38">
          <stop offset="0%" stopColor="#ffdca8" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#ffdca8" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="-20" y="-20" width="840" height="280" fill={`url(#${ids.sky})`} />
      <Stars />
      <Celestial cx={496} cy={108} moonX={252} />
      <g className="sc-cloud" fill="var(--sc-cloud)" opacity="0.86" transform="translate(154 96)">{cloud}</g>
      <g className="sc-cloud sc-cloud-slow" fill="var(--sc-cloud)" opacity="0.72">
        <g transform="translate(596 86) scale(1.15)">{cloud}</g>
      </g>
      <g className="sc-birds">
        {bird(292, 118, 0.85, 0)}
        {bird(318, 108, 0.68, 0.9)}
        {bird(568, 124, 0.72, 1.6)}
      </g>
      <g>
        <path d="M-20 254c58-68 118-114 186-118 52-3 76 28 124 34 62 8 88-58 158-62 72-4 134 52 196 36 44-11 72-4 176 48v62H-20Z" fill="var(--sc-hill-far)" />
        <path d="M180 138h36l-5 12h-26Z" fill="var(--sc-city-far)" />
        <path d="M174 132c14 8 34 8 48 0l-3 7c-13 6-29 6-42 0Z" fill="var(--sc-city-near)" />
      </g>
      <path className="sc-mist" d="M-40 198c120-20 230 16 360-4s240-18 390 8l140 12v32H-40Z" fill="var(--sc-mist-color)" />
      <path d="M-20 254c74-36 136-62 214-56 76 6 118 32 200 18s126-50 208-38 152 44 218 36v40H-20Z" fill="var(--sc-hill-near)" />
      <Skyline
        fill="var(--sc-city-far)"
        blocks={[
          [8, 30, 74], [44, 24, 104], [74, 34, 66], [138, 26, 92], [170, 34, 122],
          [210, 24, 84], [276, 22, 96], [336, 22, 82], [478, 26, 94], [564, 26, 114],
          [604, 34, 86], [648, 26, 110], [682, 34, 72], [724, 28, 98], [760, 42, 78],
        ]}
      />
      <g>
        <path d="M244 254V132l12-20 12 20v122Z" fill="var(--sc-city-near)" />
        <path d="M256 96v18" stroke="var(--sc-city-near)" strokeWidth="2.5" />
        <rect x="298" y="156" width="34" height="98" rx="2" fill="var(--sc-city-near)" />
        <g className="sc-lit" fill="var(--sc-window)">
          {[168, 180, 192, 204, 216, 228].map((y) =>
            [305, 315, 325].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2.2" />),
          )}
        </g>
        <path d="M366 254V104l22-22 22 22v150Z" fill="var(--sc-city-near)" />
        <path
          d="m366 134 44 44-44 44M410 134l-44 44 44 44M366 104l44 30M410 104l-44 30"
          stroke="var(--sc-trim)"
          strokeWidth="2.5"
          fill="none"
        />
        <path d="M381 86V58M395 86V58" stroke="var(--sc-city-near)" strokeWidth="3" />
        <g>
          <path d="M441 254l11-36 11 36" fill="none" stroke="var(--sc-city-near)" strokeWidth="3" strokeLinejoin="round" />
          <g className="sc-wheel">
            <circle cx="452" cy="218" r="24" fill="none" stroke="var(--sc-trim)" strokeWidth="2.4" />
            <circle cx="452" cy="218" r="14" fill="none" stroke="var(--sc-trim)" strokeWidth="1.2" opacity="0.6" />
            {[0, 45, 90, 135].map((deg) => (
              <line
                key={deg}
                x1="452"
                y1="194"
                x2="452"
                y2="242"
                stroke="var(--sc-trim)"
                strokeWidth="1.2"
                transform={`rotate(${deg} 452 218)`}
              />
            ))}
          </g>
          <circle cx="452" cy="218" r="3" fill="var(--sc-window)" />
        </g>
        <path d="M522 254V106l5-14h24l5 14v148Z" fill="var(--sc-city-near)" />
        <path d="M528 112v132M539 102v142M550 112v132" stroke="var(--sc-trim)" strokeWidth="2" opacity="0.7" />
        <circle className="sc-beacon" cx="539" cy="89" r="3" fill="#ff5a4f" />
      </g>
      <Skyline
        fill="var(--sc-city-near)"
        lit
        blocks={[
          [-6, 40, 50], [40, 32, 76], [104, 38, 58], [198, 38, 66], [418, 22, 54],
          [482, 32, 62], [568, 38, 56], [626, 34, 66], [702, 42, 56], [750, 54, 76],
        ]}
      />
      <rect className="sc-stage-glow" x="-20" y="-20" width="840" height="390" fill={`url(#${ids.stageGlow})`} />
      <rect x="-20" y="250" width="840" height="120" fill={`url(#${ids.water})`} />
      <path d="M-20 250h840v24c-160 12-300-8-440 2s-280 6-400-4Z" fill="var(--sc-water-band)" opacity="0.55" />
      <ellipse cx="496" cy="282" rx="88" ry="18" fill="var(--sc-sun-glow)" opacity="0.12" />
      <g className="sc-reflect">
        {reflections.map(([x, w, color], i) => (
          <g key={x} fill={color} opacity="0.55">
            <rect x={x} y={260 + (i % 3) * 5} width={w} height="3.2" rx="1.6" />
            <rect x={x + 4} y={270 + (i % 2) * 5} width={w - 8} height="2.6" rx="1.3" />
            <rect x={x + 8} y={280 + (i % 3) * 4} width={w - 14} height="2.2" rx="1.1" />
          </g>
        ))}
      </g>
      {waves(288, "var(--sc-wave-1)")}
      {waves(322, "var(--sc-wave-2)", true)}
      <g className="sc-ferry">
        <g transform="translate(278 264)">
          <path d="M-34 45h30" stroke="#fff6e8" strokeWidth="2.5" strokeLinecap="round" opacity="0.45" />
          <path d="M-6 22h148l-14 24H10Z" fill="var(--sc-ferry-dark)" />
          <path d="M-4 22h144v7H-4Z" fill="var(--sc-ferry-light)" />
          <rect x="8" y="2" width="118" height="21" rx="3" fill="var(--sc-ferry-light)" />
          <rect x="20" y="-15" width="94" height="18" rx="3" fill="var(--sc-ferry-mid)" />
          <path d="M14-15h106" stroke="var(--sc-ferry-dark)" strokeWidth="5" strokeLinecap="round" />
          {[16, 34, 52, 70, 88, 106].map((x) => (
            <rect key={x} x={x} y="7" width="11" height="10" rx="2" fill="var(--sc-cabin)" />
          ))}
          {[28, 46, 64, 82, 100].map((x) => (
            <rect key={x} x={x} y="-10" width="9" height="8" rx="1.5" fill="var(--sc-cabin)" opacity="0.9" />
          ))}
          <rect x="60" y="-34" width="14" height="17" rx="2" fill="#f0b63c" />
          <rect x="60" y="-34" width="14" height="4" fill="#2c2420" />
        </g>
      </g>
      <g className="sc-junk">
        <g transform="translate(566 266) scale(0.88)">
          <path d="M0 34h92c-6 18-20 24-46 24S6 50 0 34Z" fill="#5b2a22" />
          <path d="M6 34h80v5H6Z" fill="#8b4232" />
          <path d="M44 32C40 4 44-34 52-58c24 14 36 44 34 82Z" fill="var(--sc-sail-a)" />
          <path d="M38 30C28 10 26-8 30-26 14-14 4 4 6 26Z" fill="var(--sc-sail-b)" />
          <path d="M47 6l37 4M47-18l30 6M48-36l22 5M31-4 12 2M34 14 8 16" stroke="#8a2019" strokeWidth="2.3" />
          <circle className="sc-lit" cx="84" cy="30" r="4" fill="#ffe08a" />
        </g>
      </g>
      <g className="sc-fg">
        <path d="M-20 332h168l16 32H-20Z" fill="var(--sc-fg-dark)" />
        <path d="M-20 326h166" stroke="var(--sc-fg-rail)" strokeWidth="3.5" />
        {[12, 52, 92, 132].map((x) => (
          <line key={x} x1={x} y1="326" x2={x} y2="360" stroke="var(--sc-fg-rail)" strokeWidth="3" />
        ))}
        <g className="sc-neon">
          <path d="M-4 226h28M-4 260h28" stroke="var(--sc-fg-dark)" strokeWidth="3.5" />
          <rect x="22" y="218" width="76" height="48" rx="9" fill="#3a1728" stroke="#ff6d5a" strokeWidth="3" />
          <rect x="28" y="224" width="64" height="36" rx="5" fill="none" stroke="#ffd878" strokeWidth="2" />
          <path d="M60 230l12 12-12 12-12-12Z" fill="none" stroke="#6ce9ff" strokeWidth="2.4" />
          <circle cx="60" cy="242" r="4" fill="#ffd878" />
        </g>
        <path d="M666 364l18-32h136v32Z" fill="var(--sc-fg-dark)" />
        <path d="M684 326h136" stroke="var(--sc-fg-rail)" strokeWidth="3.5" />
        <line x1="744" y1="274" x2="744" y2="334" stroke="var(--sc-fg-dark)" strokeWidth="4.5" />
        <circle className="sc-lit" cx="744" cy="270" r="26" fill={`url(#${ids.halo})`} />
        <circle cx="744" cy="270" r="7.5" fill="#fff3c8" stroke="var(--sc-fg-dark)" strokeWidth="2" />
        <g className="sc-bough">
          <path d="M812 86c-34 8-58 22-82 42" fill="none" stroke="#53322b" strokeWidth="5" strokeLinecap="round" />
          <ellipse cx="758" cy="108" rx="14" ry="7" fill="#3a7d5c" transform="rotate(-24 758 108)" />
          <ellipse cx="786" cy="100" rx="15" ry="7.5" fill="#4e946e" transform="rotate(14 786 100)" />
          <ellipse cx="738" cy="124" rx="12" ry="6" fill="#3a7d5c" transform="rotate(-35 738 124)" />
          {[[748, 114], [774, 96], [730, 128]].map(([x, y]) => (
            <g key={`${x}-${y}`} transform={`translate(${x} ${y})`}>
              <circle r="6" fill="#f48bb0" />
              <circle r="2.2" fill="#ffe799" />
            </g>
          ))}
        </g>
      </g>
    </>
  );
}

function taipei(ids: SceneIds): ReactNode {
  return (
    <>
      <defs>
        <linearGradient id={ids.sky} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--sc-sky-top)" />
          <stop offset="58%" stopColor="var(--sc-sky-mid)" />
          <stop offset="100%" stopColor="var(--sc-sky-low)" />
        </linearGradient>
        <linearGradient id={ids.water} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--sc-tea-top)" />
          <stop offset="100%" stopColor="var(--sc-tea-deep)" />
        </linearGradient>
        <radialGradient id={ids.stageGlow} cx="0.62" cy="0.62" r="0.38">
          <stop offset="0%" stopColor="#ffe7b0" stopOpacity="0.2" />
          <stop offset="100%" stopColor="#ffe7b0" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="-20" y="-20" width="840" height="290" fill={`url(#${ids.sky})`} />
      <Stars />
      <Celestial cx={256} cy={108} moonX={542} />
      <g className="sc-cloud" fill="var(--sc-cloud)" opacity="0.88" transform="translate(86 92)">{cloud}</g>
      <g className="sc-cloud sc-cloud-slow" fill="var(--sc-cloud)" opacity="0.78">
        <g transform="translate(612 84) scale(1.16)">{cloud}</g>
      </g>
      <g className="sc-birds">
        {bird(344, 114, 0.82, 0.2)}
        {bird(368, 104, 0.66, 1.1)}
        {bird(390, 118, 0.72, 1.8)}
      </g>
      <path d="M-20 262C64 148 124 126 196 168c52 30 78-44 146-48 76-4 106 74 192 56 68-14 114-66 184-50 58 14 82 54 112 88v56H-20Z" fill="var(--sc-hill-far)" />
      <path className="sc-mist" d="M-40 202c110-24 210 14 330-6s230-16 370 10l180 10v34H-40Z" fill="var(--sc-mist-color)" />
      <path d="M-20 270c82-62 154-84 234-62s118 42 198 24 142-48 222-32 126 38 196 48v42H-20Z" fill="var(--sc-hill-near)" />
      <g opacity="0.72">
        <path d="M126 198Q246 156 364 196" fill="none" stroke="var(--sc-city-far)" strokeWidth="1.6" />
        <line x1="126" y1="198" x2="126" y2="216" stroke="var(--sc-city-far)" strokeWidth="2.5" />
        <line x1="364" y1="196" x2="364" y2="216" stroke="var(--sc-city-far)" strokeWidth="2.5" />
        <g className="sc-gondola" transform="translate(208 179)">
          <line x1="0" y1="0" x2="0" y2="8" stroke="var(--sc-city-far)" strokeWidth="1.5" />
          <rect x="-6" y="7" width="12" height="9" rx="3" fill="#e86d4c" />
          <rect x="-4" y="9" width="8" height="3.5" rx="1" fill="#fff2cc" />
        </g>
        <g className="sc-gondola sc-gondola-2" transform="translate(292 178)">
          <line x1="0" y1="0" x2="0" y2="8" stroke="var(--sc-city-far)" strokeWidth="1.5" />
          <rect x="-6" y="7" width="12" height="9" rx="3" fill="#f0b63c" />
          <rect x="-4" y="9" width="8" height="3.5" rx="1" fill="#fff2cc" />
        </g>
      </g>
      <Skyline
        fill="var(--sc-city-far)"
        lit
        blocks={[
          [222, 26, 52], [254, 32, 38], [358, 30, 60], [394, 34, 44],
          [534, 28, 52], [568, 36, 38], [620, 26, 54],
        ]}
      />
      <g transform="translate(476 0)">
        <path d="M-2.5 52h5v22h-5Z" fill="var(--sc-tower-dark)" />
        <circle className="sc-beacon" cx="0" cy="52" r="3" fill="#ff5a4f" />
        <path d="M-9 74H9l5 16h-28Z" fill="var(--sc-tower-dark)" />
        {[0, 1, 2, 3, 4, 5, 6].map((tier) => (
          <g key={tier} transform={`translate(0 ${90 + tier * 18})`}>
            <path d="M-16 18-22 0h44l-6 18Z" fill="var(--sc-tower)" />
            <path d="M-22 0h44v3.5h-44Z" fill="var(--sc-trim)" />
            <circle cx="-19" cy="4" r="2" fill="var(--sc-trim)" />
            <circle cx="19" cy="4" r="2" fill="var(--sc-trim)" />
            <path className="sc-lit" d="M-11 8h22M-9 13h18" stroke="var(--sc-window)" strokeWidth="2.2" strokeLinecap="round" />
          </g>
        ))}
        <path d="M-22 216h44l9 54h-62Z" fill="var(--sc-tower-dark)" />
        <path className="sc-lit" d="M-13 226h26M-15 237h30M-17 248h34" stroke="var(--sc-window)" strokeWidth="2.4" strokeLinecap="round" />
      </g>
      <rect className="sc-stage-glow" x="-20" y="-20" width="840" height="390" fill={`url(#${ids.stageGlow})`} />
      <path d="M-20 278c96-46 194-52 294-26s172 30 272 10 186-22 274 8v100H-20Z" fill={`url(#${ids.water})`} />
      {[296, 318, 342].map((y, row) => (
        <path
          key={y}
          d={`M-20 ${y}c96-40 194-46 294-22s172 28 272 10 186-20 274 8`}
          fill="none"
          stroke={row % 2 ? "var(--sc-tea-row-b)" : "var(--sc-tea-row-a)"}
          strokeWidth="11"
          strokeLinecap="round"
          strokeDasharray="1 17"
        />
      ))}
      <g transform="translate(604 230) scale(0.84)">
        <path d="M-46 34h92v34h-92Z" fill="var(--sc-temple-wall)" />
        <path d="M-34 40h16v28h-16ZM18 40h16v28H18Z" fill="var(--sc-temple-shade)" />
        <path d="M-11 38h22v30h-22Z" fill="#ffe0a0" />
        <path className="sc-lit" d="M-11 38h22v30h-22Z" fill="#fff2b8" />
        <path d="M-70 35C-50 29-44 17-38 6h76c6 11 12 23 32 29-26 5-114 5-140 0Z" fill="var(--sc-temple-roof)" stroke="var(--sc-temple-edge)" strokeWidth="2.5" strokeLinejoin="round" />
        <path d="M-46 8C-35 2-30-4-26-14h52c4 10 9 16 20 22-21 4-71 4-92 0Z" fill="var(--sc-temple-top)" stroke="var(--sc-temple-edge)" strokeWidth="2.5" strokeLinejoin="round" />
        <circle cy="-19" r="5.5" fill="#ffe08a" stroke="var(--sc-temple-edge)" strokeWidth="2" />
        <circle className="sc-lantern-halo" cx="-48" cy="40" r="16" fill={`url(#${ids.halo})`} />
        <circle className="sc-lantern-halo" cx="48" cy="40" r="16" fill={`url(#${ids.halo})`} />
        <circle cx="-48" cy="40" r="4.5" fill="#f4633a" />
        <circle cx="48" cy="40" r="4.5" fill="#f4633a" />
      </g>
      <g className="sc-fireflies">
        {fireflySpots.map(([x, y, delay]) => (
          <g key={`${x}-${y}`} transform={`translate(${x} ${y})`}>
            <g className="sc-firefly" style={{ animationDelay: `${delay}s` }}>
              <circle r="7" fill="#ffe98a" opacity="0.32" />
              <circle r="2.4" fill="#fff6b8" />
            </g>
          </g>
        ))}
      </g>
      {lantern(ids.halo, 156, 174, 0.86, 0)}
      {lantern(ids.halo, 318, 126, 0.62, 1.3)}
      {lantern(ids.halo, 404, 162, 0.56, 2.4)}
      {lantern(ids.halo, 558, 122, 0.7, 0.8)}
      {lantern(ids.halo, 690, 158, 0.86, 1.9)}
      <g className="sc-fg">
        <g className="sc-bamboo">
          <path d="M24 368L36 146M54 368L48 178M80 368L88 214" stroke="var(--sc-bamboo)" strokeWidth="7" strokeLinecap="round" />
          <path d="M29 294h12M31 236h12M33 182h10M48 264h10M79 292h11" stroke="var(--sc-bamboo-node)" strokeWidth="2.5" strokeLinecap="round" />
          <path d="M36 164c16-12 32-12 42-6-10 10-26 14-42 6ZM35 194c-16-10-30-8-38-2 8 10 22 12 38 2ZM50 206c16-10 30-8 38-2-8 10-22 12-38 2ZM86 232c14-10 26-10 34-4-8 8-20 12-34 4Z" fill="var(--sc-bamboo-leaf)" />
        </g>
        <g transform="translate(108 314)">
          <line x1="0" y1="0" x2="0" y2="52" stroke="#472d21" strokeWidth="4.5" />
          <path d="M-14 0h28l-4-9h-20Z" fill="#5e3a28" />
          <circle className="sc-lantern-halo" cx="0" cy="8" r="30" fill={`url(#${ids.halo})`} />
          <rect x="-7" y="0" width="14" height="16" rx="3" fill="#ffe6a6" stroke="#5e3a28" strokeWidth="2" />
        </g>
        <g className="sc-bamboo sc-bamboo-r">
          <path d="M768 368L756 164M794 368L786 196" stroke="var(--sc-bamboo)" strokeWidth="7" strokeLinecap="round" />
          <path d="M758 210c-16-10-30-8-38-2 8 10 22 12 38 2ZM760 250c-14-10-26-10-34-4 8 8 20 12 34 4ZM786 224c-14-10-26-8-34-2 8 10 20 12 34 2Z" fill="var(--sc-bamboo-leaf)" />
        </g>
      </g>
    </>
  );
}

const scenes: Record<StarterLanguage, (ids: SceneIds) => ReactNode> = { cantonese: hongKong, mandarin: taipei };

export interface SceneProps {
  lane: StarterLanguage;
  time?: TimeOfDay;
}

export function Scene({ lane, time }: SceneProps) {
  const baseId = useId();
  const ref = useRef<SVGSVGElement | null>(null);
  const [clockTime, setClockTime] = useState<TimeOfDay>(() => timeOfDayOf());
  const [inView, setInView] = useState(true);
  const [hidden, setHidden] = useState(() => document.hidden);

  useEffect(() => {
    if (time) return;
    setClockTime(timeOfDayOf());
    const id = window.setInterval(() => setClockTime(timeOfDayOf()), 60_000);
    return () => window.clearInterval(id);
  }, [time]);

  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInView(entry.isIntersecting);
      },
      { threshold: 0.01 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [lane]);

  useEffect(() => {
    const onChange = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  const resolvedTime = time ?? clockTime;
  const paused = !inView || hidden;
  const ids: SceneIds = {
    halo: `${baseId}-halo`,
    sky: `${baseId}-sky`,
    water: `${baseId}-water`,
    stageGlow: `${baseId}-glow`,
  };

  return (
    <svg
      ref={ref}
      key={lane}
      className="scene"
      data-lane={lane}
      data-time={resolvedTime}
      data-paused={paused ? "true" : undefined}
      viewBox="0 0 800 360"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
      focusable="false"
    >
      <radialGradient id={ids.halo}>
        <stop offset="0.25" stopColor="#ffd98a" stopOpacity="0.75" />
        <stop offset="1" stopColor="#ffd98a" stopOpacity="0" />
      </radialGradient>
      {scenes[lane](ids)}
    </svg>
  );
}
