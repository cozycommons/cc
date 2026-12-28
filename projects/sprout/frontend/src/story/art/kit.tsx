import type { ReactNode } from "react";

/** The colours every story picture is drawn with, so six lessons look like one book. */
export const ink = "#3d2a22";
export const paint = {
  cream: "#fff8ec",
  paper: "#fbefd9",
  sand: "#f0dcb8",
  wood: "#c98f5a",
  woodDark: "#9a6238",
  red: "#cf4a3c",
  redDark: "#9c2f25",
  jade: "#3a9a80",
  jadeDark: "#22705b",
  mustard: "#f0b63c",
  sky: "#cfe8ee",
  water: "#9bd0d9",
  navy: "#44517a",
  plum: "#8a5a86",
  grey: "#a9a7a3",
  steel: "#d9dde0",
  pink: "#f3aaa2",
  leaf: "#73b35e",
  orange: "#f08d3c",
  night: "#2c2a3d",
  white: "#ffffff",
  shade: "rgb(61 42 34 / 0.13)",
} as const;

export const skins = { light: "#f8d7b4", tan: "#e9b98c", brown: "#c98d62" } as const;

const line = { stroke: ink, strokeWidth: 3, strokeLinecap: "round", strokeLinejoin: "round" } as const;
export const outline = line;
export const thin = { ...line, strokeWidth: 2.2 } as const;
export const noFill = { ...line, fill: "none" } as const;

export type Face = "smile" | "beam" | "talk" | "shout" | "flat" | "puzzled" | "laugh" | "shock" | "worry" | "sleepy" | "yuck" | "sly";
export type Hair = "short" | "bob" | "bun" | "grey-bun" | "kid" | "bald" | "side";
export type Hat = "bowler" | "cap" | "waiter" | "shoe" | "none";
type Point = readonly [number, number];

function Limb({ from, to, colour, bend = 0.18, width = 8 }: { from: Point; to: Point; colour: string; bend?: number; width?: number }) {
  const [mx, my] = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
  const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
  const d = `M${from[0]} ${from[1]}Q${mx - dy * bend} ${my + dx * bend} ${to[0]} ${to[1]}`;
  return (
    <>
      <path d={d} fill="none" stroke={ink} strokeWidth={width + 5} strokeLinecap="round" />
      <path d={d} fill="none" stroke={colour} strokeWidth={width} strokeLinecap="round" />
    </>
  );
}

function FaceMarks({ face }: { face: Face }) {
  const eye = (cx: number, r = 2.4) => <circle cx={cx} cy="-2" r={r} fill={ink} />;
  const arcEyes = <path d="M-10-1q3-5 6 0M4-1q3-5 6 0" {...noFill} strokeWidth="2.4" />;
  switch (face) {
    case "smile":
      return <>{eye(-7)}{eye(7)}<path d="M-6 5q6 6 12 0" {...noFill} strokeWidth="2.4" /></>;
    case "beam":
      return <>{arcEyes}<path d="M-8 4q8 10 16 0Z" fill={paint.white} {...thin} /></>;
    case "talk":
      return <>{eye(-7)}{eye(7)}<ellipse cx="0" cy="7" rx="4" ry="3.4" fill={paint.redDark} {...thin} /></>;
    case "shout":
      return <>{eye(-7)}{eye(7)}<path d="M-7 3h14q0 11-7 11t-7-11Z" fill={paint.redDark} {...thin} /></>;
    case "flat":
      return <>{eye(-7)}{eye(7)}<path d="M-5 7h10" {...noFill} strokeWidth="2.4" /></>;
    case "puzzled":
      return <>{eye(-7)}{eye(7, 3)}<path d="M2-9l9-3" {...noFill} strokeWidth="2.2" /><path d="M-4 8q3-3 7 0" {...noFill} strokeWidth="2.4" /></>;
    case "laugh":
      return <>{arcEyes}<path d="M-8 3h16q0 12-8 12t-8-12Z" fill={paint.redDark} {...thin} /><path d="M-5 11q5-4 10 0" fill={paint.pink} /></>;
    case "shock":
      return <>{eye(-7, 3.4)}{eye(7, 3.4)}<ellipse cx="0" cy="8" rx="3" ry="4" fill={paint.redDark} {...thin} /></>;
    case "worry":
      return <>{eye(-7)}{eye(7)}<path d="M-12-8l7 2M12-8l-7 2" {...noFill} strokeWidth="2" /><path d="M-5 9q5-4 10 0" {...noFill} strokeWidth="2.4" /></>;
    case "sleepy":
      return <><path d="M-10-2h6M4-2h6" {...noFill} strokeWidth="2.4" /><path d="M-3 7q3 2 6 0" {...noFill} strokeWidth="2.4" /></>;
    case "yuck":
      return <><path d="M-11-4l6 3-6 3M11-4l-6 3 6 3" {...noFill} strokeWidth="2.2" /><path d="M-6 9q3-4 6 0t6 0" {...noFill} strokeWidth="2.4" /></>;
    case "sly":
      return <>{eye(-7)}{eye(7)}<path d="M-12-8h9M3-9l9-2" {...noFill} strokeWidth="2.2" /><path d="M-4 7q6 5 10-2" {...noFill} strokeWidth="2.4" /></>;
  }
}

const hairColours = { dark: "#2f2420", brown: "#6b4226", grey: "#cfcac4" };

function HairBack({ hair }: { hair: Hair }) {
  if (hair === "bob") return <path d="M-21-2c-4-30 46-30 42 0l-2 16h-38Z" fill={hairColours.dark} {...outline} />;
  if (hair === "bun") return <circle cx="0" cy="-22" r="8" fill={hairColours.dark} {...outline} />;
  if (hair === "grey-bun") return <circle cx="0" cy="-22" r="8" fill={hairColours.grey} {...outline} />;
  return null;
}

function HairFront({ hair }: { hair: Hair }) {
  switch (hair) {
    case "short":
      return <path d="M-18-4c-2-20 38-20 36 0-8-8-26-10-36 0Z" fill={hairColours.dark} {...thin} />;
    case "side":
      return <path d="M-18-3c-3-22 40-22 36 1-6-10-16-12-24-10-4 4-8 6-12 9Z" fill={hairColours.brown} {...thin} />;
    case "bob":
      return <path d="M-18-4c0-18 36-18 36 0-10-7-26-7-36 0Z" fill={hairColours.dark} {...thin} />;
    case "bun":
      return <path d="M-18-5c2-16 34-16 36 0-10-6-26-6-36 0Z" fill={hairColours.dark} {...thin} />;
    case "grey-bun":
      return <path d="M-18-5c2-16 34-16 36 0-10-6-26-6-36 0Z" fill={hairColours.grey} {...thin} />;
    case "kid":
      return <path d="M-18-3c-2-22 38-22 36 0l-6-7-6 5-6-6-6 6-6-5Z" fill={hairColours.dark} {...thin} />;
    case "bald":
      return null;
  }
}

function HatMarks({ hat }: { hat: Hat }) {
  switch (hat) {
    case "bowler":
      return (
        <g>
          <path d="M-15-13c0-22 30-22 30 0Z" fill="#2f2a2c" {...outline} />
          <path d="M-24-12h48" stroke={ink} strokeWidth="6.5" strokeLinecap="round" />
          <path d="M-14-16h28" stroke={paint.red} strokeWidth="3.4" />
        </g>
      );
    case "cap":
      return (
        <g>
          <path d="M-17-9c0-20 34-20 34 0Z" fill={paint.mustard} {...outline} />
          <path d="M10-10h17" stroke={ink} strokeWidth="5" strokeLinecap="round" />
        </g>
      );
    case "waiter":
      return <path d="M-13-15c-3-9 29-9 26 0Z" fill={paint.cream} {...thin} />;
    case "shoe":
      return (
        <g transform="translate(-2 -22)">
          <path d="M-20 8c0-10 8-14 14-12 3 6 10 8 20 9 8 1 10 7 8 10h-42Z" fill={paint.red} {...outline} />
          <path d="M-20 12h43" stroke={paint.cream} strokeWidth="3" />
          <path d="M-5 0l5 4M-1-3l5 4" stroke={paint.cream} strokeWidth="2.2" strokeLinecap="round" />
        </g>
      );
    case "none":
      return null;
  }
}

export interface PersonProps {
  x: number;
  y: number;
  /** 1 draws a figure about 110 units tall, standing on `y`. */
  s?: number;
  flip?: boolean;
  skin?: string;
  top?: string;
  legs?: string;
  hair?: Hair;
  hat?: Hat;
  face?: Face;
  /** Where each hand is, measured from the feet. The left hand is the one on the left of the picture. */
  left?: Point;
  right?: Point;
  moustache?: boolean;
  glasses?: boolean;
  tie?: string;
  apron?: string;
  blush?: boolean;
  /** Tilts the head, in degrees. */
  tilt?: number;
  className?: string;
  /** Drawn behind the arms, in the figure's own space. */
  behind?: ReactNode;
  /** Drawn over the figure, in the figure's own space. */
  children?: ReactNode;
}

export function Person({
  x, y, s = 1, flip = false, skin = skins.light, top = paint.jade, legs = paint.navy, hair = "short", hat = "none",
  face = "smile", left = [-24, -22], right = [24, -22], moustache = false, glasses = false, tie, apron, blush = false,
  tilt = 0, className, behind, children,
}: PersonProps) {
  return (
    <g transform={`translate(${x} ${y}) scale(${flip ? -s : s} ${s})`}>
      <g className={className}>
        <ellipse cx="0" cy="1" rx="26" ry="5" fill={paint.shade} />
        <path d="M-9-16v13M9-16v13" stroke={ink} strokeWidth="12" strokeLinecap="round" />
        <path d="M-9-16v13M9-16v13" stroke={legs} strokeWidth="7" strokeLinecap="round" />
        <path d="M-15-2h10M5-2h10" stroke={ink} strokeWidth="6" strokeLinecap="round" />
        {behind}
        <path d="M-19-14c-4-40 4-52 19-52s23 12 19 52Z" fill={top} {...outline} />
        {apron && <path d="M-12-52h24l3 36h-30Z" fill={apron} {...thin} />}
        {tie && <path d="M0-64l-4 7 4 22 4-22Z" fill={tie} {...thin} />}
        <Limb from={[-16, -54]} to={left} colour={top} />
        <Limb from={[16, -54]} to={right} colour={top} bend={-0.18} />
        <circle cx={left[0]} cy={left[1]} r="5.4" fill={skin} {...thin} />
        <circle cx={right[0]} cy={right[1]} r="5.4" fill={skin} {...thin} />
        <g transform={`translate(0 -84) rotate(${tilt})`}>
          <HairBack hair={hair} />
          <circle r="19" fill={skin} {...outline} />
          <HairFront hair={hair} />
          {blush && <path d="M-15 5h7M8 5h7" stroke={paint.pink} strokeWidth="5" strokeLinecap="round" opacity="0.85" />}
          <FaceMarks face={face} />
          {glasses && <path d="M-12-2a5 5 0 1 0 10 0a5 5 0 1 0-10 0M2-2a5 5 0 1 0 10 0a5 5 0 1 0-10 0M-2-2h4" {...noFill} strokeWidth="1.8" />}
          {moustache && <path d="M-10 3c3-4 7-3 10 0 3-3 7-4 10 0-3 4-7 3-10 1-3 2-7 3-10-1Z" fill="#2f2420" />}
          <HatMarks hat={hat} />
        </g>
        {children}
      </g>
    </g>
  );
}

/** A head and shoulders, for a picture answer. Drawn around 0,0 and about 90 units tall. */
export function Bust({
  skin = skins.light, top = paint.jade, hair = "short", hat = "none", face = "smile", moustache, glasses, tie, blush, tilt = 0,
}: Pick<PersonProps, "skin" | "top" | "hair" | "hat" | "face" | "moustache" | "glasses" | "tie" | "blush" | "tilt">) {
  return (
    <g>
      <path d="M-30 46c-2-24 10-34 30-34s32 10 30 34Z" fill={top} {...outline} />
      {tie && <path d="M0 14l-4 7 4 20 4-20Z" fill={tie} {...thin} />}
      <g transform={`translate(0 -8) rotate(${tilt}) scale(1.35)`}>
        <HairBack hair={hair} />
        <circle r="19" fill={skin} {...outline} />
        <HairFront hair={hair} />
        {blush && <path d="M-15 5h7M8 5h7" stroke={paint.pink} strokeWidth="5" strokeLinecap="round" opacity="0.85" />}
        <FaceMarks face={face} />
        {glasses && <path d="M-12-2a5 5 0 1 0 10 0a5 5 0 1 0-10 0M2-2a5 5 0 1 0 10 0a5 5 0 1 0-10 0M-2-2h4" {...noFill} strokeWidth="1.8" />}
        {moustache && <path d="M-10 3c3-4 7-3 10 0 3-3 7-4 10 0-3 4-7 3-10 1-3 2-7 3-10-1Z" fill="#2f2420" />}
        <HatMarks hat={hat} />
      </g>
    </g>
  );
}

/** A speech balloon with its tail at the bottom left. Words never go in it, only marks. */
export function Balloon({ x, y, w = 44, h = 30, flip = false, fill = paint.white, children }: {
  x: number; y: number; w?: number; h?: number; flip?: boolean; fill?: string; children?: ReactNode;
}) {
  return (
    <g transform={`translate(${x} ${y}) scale(${flip ? -1 : 1} 1)`}>
      <path d={`M0 0h${w}a8 8 0 0 1 8 8v${h - 16}a8 8 0 0 1-8 8h-${w - 14}l-10 10 2-10h-4a8 8 0 0 1-8-8v-${h - 16}a8 8 0 0 1 8-8Z`} fill={fill} {...outline} />
      <g transform={`translate(${w / 2} ${h / 2}) scale(${flip ? -1 : 1} 1)`}>{children}</g>
    </g>
  );
}

export const Dots = () => (
  <g fill={ink}>
    <circle cx="-9" r="2.6" />
    <circle r="2.6" />
    <circle cx="9" r="2.6" />
  </g>
);

export const Mark = ({ children, size = 22, fill = ink }: { children: string; size?: number; fill?: string }) => (
  <text textAnchor="middle" dominantBaseline="central" fontSize={size} fontWeight="800" fill={fill} fontFamily="system-ui, sans-serif">{children}</text>
);

/** A drawn tick. A font's tick is not on every device, and where it is missing a blank box shows instead. */
export const Tick = ({ size = 20, colour = ink }: { size?: number; colour?: string }) => (
  <path
    d={`M${-size * 0.32} 0l${size * 0.22} ${size * 0.24}l${size * 0.42}-${size * 0.5}`}
    fill="none"
    stroke={colour}
    strokeWidth={size * 0.17}
    strokeLinecap="round"
    strokeLinejoin="round"
  />
);

export const Scribble = () => (
  <path d="M-14-6q4-5 8 0t8 0 8 0M-14 2q4-5 8 0t8 0 8 0M-14 10q4-5 8 0t8 0" {...noFill} strokeWidth="2" />
);

/** Three short lines that say something just moved, shook or made a noise. */
export function Burst({ x, y, r = 14, colour = ink, className }: { x: number; y: number; r?: number; colour?: string; className?: string }) {
  return (
    <g transform={`translate(${x} ${y})`} className={className}>
      <path d={`M0-${r}v-${r * 0.6}M${r * 0.8}-${r * 0.6}l${r * 0.5}-${r * 0.4}M-${r * 0.8}-${r * 0.6}l-${r * 0.5}-${r * 0.4}`} fill="none" stroke={colour} strokeWidth="3" strokeLinecap="round" />
    </g>
  );
}

export function Steam({ x, y, className = "sa-steam" }: { x: number; y: number; className?: string }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <path className={className} d="M-8 0q-5-7 0-13t0-13M2 0q-5-7 0-13t0-13M12 0q-5-7 0-13t0-13" fill="none" stroke={paint.grey} strokeWidth="2.6" strokeLinecap="round" />
    </g>
  );
}

export function Floor({ y = 196, colour = paint.sand, wall = paint.paper }: { y?: number; colour?: string; wall?: string }) {
  return (
    <>
      <rect width="320" height="240" fill={wall} />
      <rect y={y} width="320" height={240 - y} fill={colour} />
      <path d={`M0 ${y}h320`} stroke={ink} strokeWidth="3" />
    </>
  );
}
