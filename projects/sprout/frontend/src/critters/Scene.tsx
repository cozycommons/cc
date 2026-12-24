import type { ReactNode } from "react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import "./scene.css";

const cloud = (
  <path d="M0 0c-14 0-16-17-3-19 2-16 26-19 32-5 9-8 25-1 23 11 12 0 13 13 1 13Z" />
);

function Skyline({ blocks, fill, lit }: { blocks: [number, number, number][]; fill: string; lit?: string }) {
  return (
    <g>
      {blocks.map(([x, width, height]) => (
        <g key={x}>
          <rect x={x} y={250 - height} width={width} height={height + 4} rx="2" fill={fill} />
          {lit &&
            Array.from({ length: Math.floor((height - 12) / 13) }, (_, row) =>
              Array.from({ length: Math.floor((width - 6) / 9) }, (_, column) =>
                (x + row * 3 + column * 5) % 4 === 0 ? null : (
                  <rect key={`${row} ${column}`} x={x + 5 + column * 9} y={258 - height + row * 13} width="4.500" height="6" rx="1" fill={lit} />
                ),
              ),
            )}
        </g>
      ))}
    </g>
  );
}

const waves = (y: number, stroke: string) => (
  <path
    className="sc-waves"
    d={`M-60 ${y}${"q10-6 20 0t20 0".repeat(24)}`}
    fill="none"
    stroke={stroke}
    strokeWidth="3"
    strokeLinecap="round"
    strokeDasharray="34 46"
  />
);

const lantern = (x: number, y: number, size: number, delay: number) => (
  <g key={x} transform={`translate(${x} ${y}) scale(${size})`}>
    <g className="sc-lantern" style={{ animationDelay: `${delay}s` }}>
      <circle r="30" fill="#ffd98a" opacity="0.3" />
      <path d="M-13 14c-5-20-3-31 4-34 6-3 13-3 18 0 7 3 9 14 4 34-8 4-18 4-26 0Z" fill="#f4743b" stroke="#b8431c" strokeWidth="2" />
      <ellipse cy="11" rx="8" ry="5" fill="#ffe7a6" />
      <path d="M-5 13c-3-14-2-26 1-32M5 13c3-14 2-26-1-32" stroke="#ffa76b" strokeWidth="2" fill="none" />
    </g>
  </g>
);

const hongKong = (
  <>
    <circle cx="498" cy="92" r="66" fill="#ffd9a0" opacity="0.5" />
    <circle cx="498" cy="92" r="42" fill="#ffc46b" />
    <g className="sc-cloud" fill="#fff6e8" opacity="0.9" transform="translate(90 80)">{cloud}</g>
    <g className="sc-cloud sc-cloud-slow" fill="#fff6e8" opacity="0.75"><g transform="translate(600 62) scale(1.200)">{cloud}</g></g>
    <path d="M-20 252c60-70 110-112 176-116 52-3 74 28 118 34 60 8 84-70 160-74 82-4 150 90 246 100l160 20v40H-20Z" fill="#f0a58c" />
    <path d="M-20 252c70-34 130-62 210-58s120 34 200 20 130-52 210-40 150 46 240 40v40H-20Z" fill="#d9786a" />
    <Skyline
      fill="#8f3f45"
      blocks={[[8, 30, 74], [44, 24, 104], [74, 34, 66], [140, 26, 92], [172, 34, 128], [212, 24, 84], [276, 30, 108], [312, 24, 78], [472, 28, 100], [506, 34, 72], [548, 24, 122], [606, 36, 88], [650, 26, 112], [684, 34, 70], [726, 28, 98], [762, 40, 76]]}
    />
    <g>
      <path d="M382 254V88l22-22 22 22v166Z" fill="#6f2b36" />
      <path d="m382 122 44 44-44 44M426 122l-44 44 44 44M382 88l44 34M426 88l-44 34" stroke="#f3b28d" strokeWidth="2.500" fill="none" />
      <path d="M397 72V40M411 72V40" stroke="#6f2b36" strokeWidth="3" />
      <path d="M582 254V74c0-14 20-14 20 0v180Z" fill="#6f2b36" />
      <path d="M585 92h14M585 106h14M585 120h14M585 134h14M585 148h14M585 162h14" stroke="#f3b28d" strokeWidth="2.500" />
    </g>
    <Skyline
      fill="#6f2b36"
      lit="#ffd58a"
      blocks={[[-6, 40, 48], [40, 32, 76], [106, 38, 58], [232, 40, 72], [336, 36, 52], [438, 30, 68], [522, 44, 50], [628, 34, 64], [704, 42, 56], [752, 50, 74]]}
    />
    <rect x="-20" y="250" width="860" height="160" fill="#2f7f86" />
    <path d="M-20 250h860v26c-160 14-300-8-440 2s-280 6-420-4Z" fill="#4a9ca0" />
    {waves(292, "#8fd0cc")}
    {waves(326, "#6cb7b6")}
    <g className="sc-ferry">
      <g transform="translate(300 262)">
        <path d="M-6 22h148l-14 24H10Z" fill="#1d5a46" />
        <path d="M-4 22h144v7H-4Z" fill="#fff6e8" />
        <rect x="8" y="2" width="118" height="21" rx="3" fill="#fffdf5" />
        <rect x="20" y="-15" width="94" height="18" rx="3" fill="#2f8f70" />
        <path d="M14-15h106" stroke="#1d5a46" strokeWidth="5" strokeLinecap="round" />
        {[16, 34, 52, 70, 88, 106].map((x) => <rect key={x} x={x} y="7" width="11" height="10" rx="2" fill="#8c4a3a" />)}
        <rect x="60" y="-34" width="14" height="17" rx="2" fill="#f0b63c" />
      </g>
    </g>
    <g className="sc-junk">
      <g transform="translate(662 268) scale(0.900)">
        <path d="M0 34h92c-6 18-20 24-46 24S6 50 0 34Z" fill="#5b2a22" />
        <path d="M44 32C40 4 44-34 52-58c24 14 36 44 34 82Z" fill="#c2372d" />
        <path d="M38 30C28 10 26-8 30-26 14-14 4 4 6 26Z" fill="#dd5a45" />
        <path d="M47 6l37 4M47-18l30 6M31-4 12 2M34 14 8 16" stroke="#8a2019" strokeWidth="2.500" />
      </g>
    </g>
  </>
);

const taipei = (
  <>
    <circle cx="246" cy="86" r="58" fill="#fff3c8" opacity="0.6" />
    <circle cx="246" cy="86" r="36" fill="#ffe08a" />
    <g className="sc-cloud" fill="#ffffff" opacity="0.9" transform="translate(60 74)">{cloud}</g>
    <g className="sc-cloud sc-cloud-slow" fill="#ffffff" opacity="0.8"><g transform="translate(640 56) scale(1.200)">{cloud}</g></g>
    <path d="M-20 260C60 150 120 132 190 172c50 28 72-40 140-46 76-6 104 76 190 60 70-14 112-66 180-52 60 12 90 60 130 90v50H-20Z" fill="#9fcdb4" />
    <path d="M-20 268c80-60 150-84 230-62s120 40 200 24 140-46 220-30 130 40 210 50v40H-20Z" fill="#6fb091" />
    <Skyline fill="#4f9484" blocks={[[250, 26, 56], [282, 32, 40], [388, 30, 62], [424, 36, 44], [560, 28, 54], [594, 38, 38], [640, 26, 58]]} />
    <g transform="translate(500 0)">
      <path d="M-3 30h6v24h-6Z" fill="#1f5f56" />
      <path d="M-9 54H9l5 16h-28Z" fill="#1f5f56" />
      {[0, 1, 2, 3, 4, 5].map((tier) => (
        <g key={tier} transform={`translate(0 ${70 + tier * 22})`}>
          <path d="M-17 22-23 0h46l-6 22Z" fill="#2c7a6c" />
          <path d="M-23 0h46v4h-46Z" fill="#9be0c8" />
          <path d="M-12 9h24M-10 15h20" stroke="#ffe7a6" strokeWidth="2.500" strokeLinecap="round" />
        </g>
      ))}
      <path d="M-24 202h48l9 60h-66Z" fill="#1f5f56" />
      <path d="M-14 214h28M-16 226h32M-18 238h36" stroke="#ffe7a6" strokeWidth="2.500" strokeLinecap="round" />
    </g>
    <path d="M-20 282c90-46 190-52 290-26s170 30 270 10 190-24 300 6v140H-20Z" fill="#3f8f68" />
    {[300, 322, 346].map((y, row) => (
      <path key={y} d={`M-20 ${y}c90-40 190-46 290-22s170 28 270 10 190-22 300 6`} fill="none" stroke={row % 2 ? "#2f7853" : "#5cb07f"} strokeWidth="11" strokeLinecap="round" strokeDasharray="1 17" />
    ))}
    <g transform="translate(752 226) scale(0.800)">
      <path d="M-46 34h92v34h-92Z" fill="#c2443a" />
      <path d="M-34 40h16v28h-16ZM18 40h16v28H18Z" fill="#7c1f19" />
      <path d="M-10 38h20v30h-20Z" fill="#ffe0a0" />
      <path d="M-66 36C-50 30-44 18-38 6h76c6 12 12 24 28 30-24 4-108 4-132 0Z" fill="#e58a2f" stroke="#a8541a" strokeWidth="2.500" strokeLinejoin="round" />
      <path d="M-44 8C-34 2-30-4-26-14h52c4 10 8 16 18 22-20 4-68 4-88 0Z" fill="#f2a43e" stroke="#a8541a" strokeWidth="2.500" strokeLinejoin="round" />
      <circle cy="-19" r="6" fill="#ffe08a" stroke="#a8541a" strokeWidth="2" />
    </g>
    {lantern(112, 172, 0.9, 0)}
    {lantern(352, 92, 0.62, 1.4)}
    {lantern(592, 116, 0.72, 0.7)}
    {lantern(742, 150, 0.9, 2.1)}
  </>
);

const scenes: Record<LaneType, ReactNode> = { cantonese: hongKong, mandarin: taipei };

export function Scene({ lane }: { lane: LaneType }) {
  return (
    <svg
      key={lane}
      className="scene"
      data-lane={lane}
      viewBox="0 0 800 360"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
      focusable="false"
    >
      {scenes[lane]}
    </svg>
  );
}
