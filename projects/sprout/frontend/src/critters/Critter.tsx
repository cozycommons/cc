import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AvatarId } from "../../../src/contracts/table.ts";
import { props } from "./props";
import "./critters.css";

export type CritterMood = "idle" | "wave" | "listen" | "check" | "cheer";
export type CritterReaction = "tap" | "done";

interface Skin {
  fur: string;
  edge: string;
  limb: string;
  belly: string;
  muzzle: string;
  pad: string;
  darkFace?: boolean;
}

const ink = "#2b1a16";
const cream = "#fff4e3";

const skins: Record<AvatarId, Skin> = {
  "red-panda": { fur: "#cf5c28", edge: "#8d3515", limb: "#2c1d19", belly: "#3d2923", muzzle: cream, pad: "#6f4a40" },
  "brown-bear": { fur: "#b5764a", edge: "#7b4527", limb: "#9e6138", belly: "#efd3aa", muzzle: "#f6e1c1", pad: "#e2b890" },
  "formosan-bear": { fur: "#443a3e", edge: "#20191c", limb: "#352c30", belly: "#4e4348", muzzle: "#ddb890", pad: "#7c6767", darkFace: true },
  "calico-cat": { fur: "#fff8ec", edge: "#bf9b7b", limb: "#fff8ec", belly: "#ffffff", muzzle: "#ffffff", pad: "#f6bfb4" },
  shiba: { fur: "#eda552", edge: "#ab6620", limb: "#e59640", belly: "#fff6e6", muzzle: "#fff6e6", pad: "#c9854a" },
  panda: { fur: "#fffdf8", edge: "#afa190", limb: "#373031", belly: "#ffffff", muzzle: "#ffffff", pad: "#6e5c5d" },
  frog: { fur: "#79c06c", edge: "#3c7a38", limb: "#68af5c", belly: "#eaf6cd", muzzle: "#a8da93", pad: "#a8da93" },
  bunny: { fur: "#fbf1e9", edge: "#c2a290", limb: "#fbf1e9", belly: "#ffffff", muzzle: "#ffffff", pad: "#f7c2bc" },
};

const skulls: Record<AvatarId, string> = {
  "red-panda": "M100 38c38 0 60 18 65 44 4 10 9 14 7 21-2 6-8 9-12 14-12 16-32 25-60 25s-48-9-60-25c-4-5-10-8-12-14-2-7 3-11 7-21 5-26 27-44 65-44Z",
  "brown-bear": "M100 36c45 0 69 24 70 57 1 28-23 49-70 49s-71-21-70-49c1-33 25-57 70-57Z",
  "formosan-bear": "M100 38c40 0 62 21 66 47 5 8 7 15 3 22-4 7-10 10-15 15-12 13-30 20-54 20s-42-7-54-20c-5-5-11-8-15-15-4-7-2-14 3-22 4-26 26-47 66-47Z",
  "calico-cat": "M100 42c38 0 62 18 66 44 4 6 6 12 3 18-3 5-8 7-12 12-12 17-31 24-57 24s-45-7-57-24c-4-5-9-7-12-12-3-6-1-12 3-18 4-26 28-44 66-44Z",
  shiba: "M100 38c34 0 56 18 63 45 7 12 10 23 5 33-7 15-31 26-68 26s-61-11-68-26c-5-10-2-21 5-33 7-27 29-45 63-45Z",
  panda: "M100 40c44 0 70 21 72 52 2 30-24 50-72 50s-74-20-72-50c2-31 28-52 72-52Z",
  frog: "M100 50c46 0 74 19 74 46 0 28-26 46-74 46s-74-18-74-46c0-27 28-46 74-46Z",
  bunny: "M100 42c34 0 56 18 62 45 5 21-10 53-62 53S33 108 38 87c6-27 28-45 62-45Z",
};

const mirror = (part: ReactNode) => (
  <>
    <g className="cr-ear cr-ear-l">{part}</g>
    <g transform="matrix(-1 0 0 1 200 0)">
      <g className="cr-ear cr-ear-r">{part}</g>
    </g>
  </>
);

const roundEar = (fill: string, edge: string, inner: string, r = 21, cx = 52, cy = 49) =>
  mirror(
    <>
      <circle cx={cx} cy={cy} r={r} fill={fill} stroke={edge} strokeWidth="3" />
      <circle cx={cx + 2} cy={cy + 3} r={r * 0.54} fill={inner} />
      <path d={`M${cx - 5} ${cy + 5}q6-5 12-1`} stroke={fill} strokeWidth="3" strokeLinecap="round" fill="none" />
    </>,
  );

const ears: Record<AvatarId, ReactNode> = {
  "red-panda": mirror(
    <>
      <path d="M34 80C22 52 24 26 37 20c14-6 36 8 46 26Z" fill={cream} stroke="#c8b196" strokeWidth="3" strokeLinejoin="round" />
      <path d="M40 70c-7-17-6-32 1-35 8-4 20 5 28 18Z" fill="#a84922" />
      <path d="M44 65c-3-8-2-16 2-19 4-2 10 3 14 10Z" fill="#5e2a18" opacity="0.55" />
    </>,
  ),
  "brown-bear": roundEar("#b5764a", "#7b4527", "#f0b99a"),
  "formosan-bear": roundEar("#443a3e", "#20191c", "#8f716a", 23, 45, 49),
  "calico-cat": (
    <>
      <g className="cr-ear cr-ear-l">
        <path d="M37 76C30 46 33 24 41 18c9-4 29 10 41 28Z" fill="#f09a45" stroke="#bf671c" strokeWidth="3" strokeLinejoin="round" />
        <path d="M45 62c-4-15-3-28 2-30 5-2 14 7 21 17Z" fill="#ffc7b6" />
        <path d="M46 58q7-5 13-1" stroke="#fff8ec" strokeWidth="3" strokeLinecap="round" fill="none" />
      </g>
      <g transform="matrix(-1 0 0 1 200 0)">
        <g className="cr-ear cr-ear-r">
          <path d="M37 76C30 46 33 24 41 18c9-4 29 10 41 28Z" fill="#54413d" stroke="#342625" strokeWidth="3" strokeLinejoin="round" />
          <path d="M45 62c-4-15-3-28 2-30 5-2 14 7 21 17Z" fill="#ffc7b6" />
          <path d="M46 58q7-5 13-1" stroke="#fff8ec" strokeWidth="3" strokeLinecap="round" fill="none" />
        </g>
      </g>
    </>
  ),
  shiba: mirror(
    <>
      <path d="M37 74C30 45 33 24 42 19c10-4 29 11 40 27Z" fill="#eda552" stroke="#ab6620" strokeWidth="3" strokeLinejoin="round" />
      <path d="M45 61c-4-15-3-27 2-29 5-2 14 7 21 17Z" fill="#fff0dc" />
      <path d="M46 57q6-5 13-2" stroke="#eda552" strokeWidth="3" strokeLinecap="round" fill="none" />
    </>,
  ),
  panda: roundEar("#373031", "#201b1c", "#5b4e50"),
  frog: mirror(
    <>
      <circle cx="62" cy="44" r="24" fill="#79c06c" stroke="#3c7a38" strokeWidth="3" />
      <path d="M45 34a19 19 0 0 1 20-10" fill="none" stroke="#b6e5a3" strokeWidth="3.5" strokeLinecap="round" opacity="0.7" />
      <circle cx="62" cy="44" r="16" fill="#fffef6" />
    </>,
  ),
  bunny: (
    <>
      <g className="cr-ear cr-ear-l">
        <path d="M58 58C42 30 40-3 56-6c16-3 26 26 28 56Z" fill="#fbf1e9" stroke="#c2a290" strokeWidth="3" strokeLinejoin="round" />
        <path d="M63 45C55 24 52 5 58 3c8-1 13 19 15 39Z" fill="#f9bfb8" />
        <path d="M65 40c-4-12-5-22-2-26" stroke="#f29d96" strokeWidth="2.5" strokeLinecap="round" fill="none" opacity="0.55" />
      </g>
      <g transform="rotate(11 132 54)">
        <g className="cr-ear cr-ear-r">
          <path d="M142 58c16-28 18-61 2-64-16-3-26 26-28 56Z" fill="#fbf1e9" stroke="#c2a290" strokeWidth="3" strokeLinejoin="round" />
          <path d="M137 45c8-21 11-40 5-42-8-1-13 19-15 39Z" fill="#f9bfb8" />
          <path d="M135 40c4-12 5-22 2-26" stroke="#f29d96" strokeWidth="2.5" strokeLinecap="round" fill="none" opacity="0.55" />
        </g>
      </g>
    </>
  ),
};

const markings: Record<AvatarId, ReactNode> = {
  "red-panda": (
    <>
      {/* Continuous fluffy white cheek-to-muzzle mask */}
      <path
        d="M22 88c14-6 27-2 36 8 6 7 16 4 24-4 6-6 12-9 18-9s12 3 18 9c8 8 18 11 24 4 9-10 22-14 36-8v58H22Z"
        fill={cream}
      />
      {/* White eyebrow tufts right above inner eyes */}
      <path d="M62 79c5-11 16-14 23-8-5 7-13 10-23 8Z" fill={cream} />
      <path d="M138 79c-5-11-16-14-23-8 5 7 13 10 23 8Z" fill={cream} />
      {/* Russet tear-marks flowing smoothly from outer eyes under the cheeks */}
      <path d="M55 88c1 19 11 31 27 32-11-3-17-12-17-27Z" fill="#9c3818" />
      <path d="M145 88c-1 19-11 31-27 32 11-3 17-12 17-27Z" fill="#9c3818" />
      {/* Soft forehead fur tuft */}
      <path d="M90 42q5 7 10 2 5 5 10-2" stroke="#ad451c" strokeWidth="3.2" strokeLinecap="round" fill="none" />
      {/* Delicate white whiskers */}
      <g stroke="#d8c6b0" strokeWidth="1.8" strokeLinecap="round" fill="none" opacity="0.85">
        <path d="M66 112l-26-4M66 117l-28 2M68 122l-24 8" />
        <path d="M134 112l26-4M134 117l28 2M132 122l24 8" />
      </g>
    </>
  ),
  "brown-bear": (
    <>
      <path d="M60 72q10-5 20-1M140 72q-10-5-20-1" stroke="#7b4527" strokeWidth="3.5" strokeLinecap="round" fill="none" />
      <path d="M92 40q4 8 8 3 4 5 8-3" stroke="#965a33" strokeWidth="3.5" strokeLinecap="round" fill="none" />
    </>
  ),
  "formosan-bear": (
    <>
      <path d="M40 72c12-22 36-32 60-32s48 10 60 32" fill="none" stroke="#6c5f66" strokeWidth="7" strokeLinecap="round" opacity="0.45" />
      <path d="M36 96q8 3 13 9M164 96q-8 3-13 9" stroke="#63565c" strokeWidth="3" strokeLinecap="round" fill="none" />
    </>
  ),
  "calico-cat": (
    <>
      <path d="M22 30h65c3 22-8 42-31 48-15 4-28 1-38-4Z" fill="#f09a45" />
      <path d="M36 46c11-4 22-4 32 0M32 58c10-3 20-3 28 1" stroke="#d57b28" strokeWidth="3.5" strokeLinecap="round" fill="none" opacity="0.7" />
      <path d="M178 26h-60c-2 20 8 39 32 45 12 3 23 2 33-3Z" fill="#54413d" />
      <path d="M28 102l18 2M26 112l20-1M30 121l16-4M172 102l-18 2M174 112l-20-1M170 121l-16-4" stroke="#b69072" strokeWidth="2.4" strokeLinecap="round" />
    </>
  ),
  shiba: (
    <>
      <path d="M20 90c24-7 44 4 52 19 4 12 0 26-10 38H20Z" fill="#fff6e6" />
      <path d="M180 90c-24-7-44 4-52 19-4 12 0 26 10 38h42Z" fill="#fff6e6" />
      <ellipse cx="72" cy="70" rx="8.5" ry="5.5" fill="#fff6e6" transform="rotate(-12 72 70)" />
      <ellipse cx="128" cy="70" rx="8.5" ry="5.5" fill="#fff6e6" transform="rotate(12 128 70)" />
      <path d="M95 88q5 5 10 0" stroke="#d9893a" strokeWidth="2.5" strokeLinecap="round" fill="none" opacity="0.55" />
    </>
  ),
  panda: (
    <>
      <ellipse cx="69" cy="94" rx="20" ry="24" fill="#373031" transform="rotate(27 69 94)" />
      <ellipse cx="131" cy="94" rx="20" ry="24" fill="#373031" transform="rotate(-27 131 94)" />
      <ellipse cx="68" cy="90" rx="14" ry="16" fill="#4a4142" transform="rotate(27 68 90)" opacity="0.45" />
      <ellipse cx="132" cy="90" rx="14" ry="16" fill="#4a4142" transform="rotate(-27 132 90)" opacity="0.45" />
    </>
  ),
  frog: (
    <>
      <path d="M20 110c40 22 120 22 160 0v38H20Z" fill="#eaf6cd" />
      <circle cx="44" cy="84" r="5" fill="#5da652" opacity="0.55" />
      <circle cx="35" cy="94" r="3" fill="#5da652" opacity="0.45" />
      <circle cx="156" cy="84" r="5" fill="#5da652" opacity="0.55" />
      <circle cx="165" cy="94" r="3" fill="#5da652" opacity="0.45" />
    </>
  ),
  bunny: (
    <>
      <path d="M32 108l15 2M32 117l14-2M168 108l-15 2M168 117l-14-2" stroke="#c8a898" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M93 46q4 6 7 2 4 4 7-2" stroke="#dfc6b8" strokeWidth="3" strokeLinecap="round" fill="none" />
    </>
  ),
};

const tails: Record<AvatarId, ReactNode> = {
  "red-panda": (
    <>
      <path d="M128 196c33 8 53-12 45-41" stroke="#8d3515" strokeWidth="31" strokeLinecap="round" fill="none" />
      <path d="M128 196c33 8 53-12 45-41" stroke="#cf5c28" strokeWidth="25" strokeLinecap="round" fill="none" />
      <path d="M150 183c6 7 11 11 17 12M162 169c6 5 12 7 18 7M168 154c5 3 10 4 15 3" stroke="#8d3515" strokeWidth="6" strokeLinecap="round" fill="none" opacity="0.72" />
      <circle cx="173" cy="154" r="11.5" fill="#2c1d19" />
    </>
  ),
  "brown-bear": <circle cx="143" cy="194" r="11" fill="#9e6138" stroke="#7b4527" strokeWidth="3" />,
  "formosan-bear": <circle cx="143" cy="194" r="10" fill="#352c30" stroke="#20191c" strokeWidth="2.5" />,
  "calico-cat": (
    <>
      <path d="M132 202c37 4 45-21 32-46" stroke="#bf9b7b" strokeWidth="17.5" strokeLinecap="round" fill="none" />
      <path d="M132 202c37 4 45-21 32-46" stroke="#fff8ec" strokeWidth="11.5" strokeLinecap="round" fill="none" />
      <path d="M167 187c4-7 4-14 0-21" stroke="#f09a45" strokeWidth="11.5" strokeLinecap="round" fill="none" />
      <path d="M168 168c-1-4-2-8-4-12" stroke="#54413d" strokeWidth="11.5" strokeLinecap="round" fill="none" />
    </>
  ),
  shiba: (
    <>
      <path d="M134 194c31 2 41-21 26-34-10-7-21 2-15 12" stroke="#ab6620" strokeWidth="22" strokeLinecap="round" fill="none" />
      <path d="M134 194c31 2 41-21 26-34-10-7-21 2-15 12" stroke="#eda552" strokeWidth="16" strokeLinecap="round" fill="none" />
      <path d="M142 195c16 0 26-10 24-21" stroke="#fff6e6" strokeWidth="6" strokeLinecap="round" fill="none" />
    </>
  ),
  panda: <circle cx="143" cy="196" r="10" fill="#373031" stroke="#201b1c" strokeWidth="2.5" />,
  frog: null,
  bunny: (
    <g fill="#ffffff" stroke="#c2a290" strokeWidth="2.8">
      <circle cx="146" cy="193" r="14" />
      <circle cx="155" cy="186" r="7" stroke="none" />
      <circle cx="156" cy="198" r="6.5" stroke="none" />
    </g>
  ),
};

const chest: Partial<Record<AvatarId, ReactNode>> = {
  "red-panda": (
    <>
      <path d="M61 132c21 10 57 10 78 0l3 16c-25 14-59 14-84 0Z" fill="#2f8f70" stroke="#1f634d" strokeWidth="2" strokeLinejoin="round" />
      <path d="M74 147c-6 11-6 21-3 31l15-4c-3-7-2-15 1-22Z" fill="#257a5f" stroke="#1f634d" strokeWidth="2" strokeLinejoin="round" />
      <path d="M76 143c14 5 34 5 48 0" stroke="#78d4b2" strokeWidth="2" strokeLinecap="round" fill="none" opacity="0.65" />
    </>
  ),
  "brown-bear": <path d="M84 166q8 7 16 0 8 7 16 0" stroke="#dcb989" strokeWidth="2.5" strokeLinecap="round" fill="none" />,
  "formosan-bear": (
    <path d="M65 155c13 6 25 20 35 31 10-11 22-25 35-31l3 12c-14 7-26 20-38 35-12-15-24-28-38-35Z" fill="#fff4db" />
  ),
  "calico-cat": (
    <>
      <path d="M64 146c20 12 52 12 72 0l2 9.5c-22 13-54 13-76 0Z" fill="#c2372d" />
      <circle cx="100" cy="164" r="8.5" fill="#f3bd3d" stroke="#b67d15" strokeWidth="2" />
      <circle cx="97" cy="161" r="2.2" fill="#fff4c2" />
      <path d="M95 165.5h10M100 165.5v5" stroke="#8c5c0a" strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  shiba: <path d="M78 164q11 8 22 2 11 6 22-2" stroke="#ecd9bc" strokeWidth="2.5" strokeLinecap="round" fill="none" />,
  bunny: <path d="M85 167q7 6 15 0 8 6 15 0" stroke="#ebd8cd" strokeWidth="2.5" strokeLinecap="round" fill="none" />,
};

const crown: Partial<Record<AvatarId, ReactNode>> = {
  "red-panda": (
    <g className="cr-leaf">
      <path d="M100 42c0-9 0-14 1-20" stroke="#2f7a45" strokeWidth="5" strokeLinecap="round" fill="none" />
      <path d="M100 24C86 24 76 16 74 4c14-2 25 6 26 20Z" fill="#5cb974" stroke="#2f7a45" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M101 22c2-14 12-22 27-21-1 13-12 22-27 21Z" fill="#7fd48d" stroke="#2f7a45" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M97 20C90 16 84 12 80 8M104 19c7-4 13-8 18-13" stroke="#2f7a45" strokeWidth="1.8" strokeLinecap="round" fill="none" opacity="0.6" />
    </g>
  ),
  "brown-bear": <path d="M92 38c3-7 8-9 10-4 3-5 8-4 10 3" fill="#b5764a" stroke="#7b4527" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />,
  panda: <path d="M95 41c2-5 6-6 8-2 2-3 5-2 6 2" fill="#373031" />,
};

function Eyes({ id, dark }: { id: AvatarId; dark?: boolean }) {
  const onTop = id === "frog";
  const spots = onTop ? [62, 138] : [71, 129];
  const y = onTop ? 44 : 92;
  const happy = id === "panda" || dark ? "#fffdf8" : ink;
  return (
    <>
      <g className="cr-eyes">
        {spots.map((x) => (
          <g key={x} className="cr-eye">
            {(dark || id === "panda") && <ellipse cx={x} cy={y} rx="12" ry="13.5" fill="#fffdf8" />}
            <ellipse cx={x} cy={y} rx="8.8" ry="10.8" fill={ink} />
            <circle cx={x + 3.1} cy={y - 4.1} r="3.6" fill="#fff" />
            <circle cx={x - 3} cy={y + 4} r="1.8" fill="#fff" opacity="0.82" />
          </g>
        ))}
      </g>
      <g className="cr-happy" fill="none" stroke={onTop ? ink : happy} strokeWidth="5.5" strokeLinecap="round">
        {spots.map((x) => (
          <path key={x} d={`M${x - 10} ${y + 4}q10-15 20 0`} />
        ))}
      </g>
      <g className="cr-brow-check" fill="none" stroke={onTop ? "#3c7a38" : happy} strokeWidth="3.8" strokeLinecap="round">
        <path d={`M${spots[0] - 9} ${y - 16}q9-6 18-1`} />
        <path d={`M${spots[1] - 9} ${y - 13}q9-2 18 1`} />
      </g>
    </>
  );
}

export interface CritterProps {
  id: AvatarId;
  mood?: CritterMood;
  crop?: "full" | "bust" | "head";
}

const leftArms: Record<CritterMood, { path: string; inFront?: boolean }> = {
  idle: { path: "M64 162q-10 10-8 20" },
  wave: { path: "M64 162Q36 150 38 122" },
  cheer: { path: "M64 160Q34 146 34 112" },
  listen: { path: "M64 162Q26 150 36 104", inFront: true },
  check: { path: "M66 164Q44 160 76 138", inFront: true },
};

const views = { full: "0 -14 200 244", bust: "10 -12 180 180", head: "10 -6 180 162" };

const reactMs: Record<CritterReaction, number> = { tap: 660, done: 980 };

const RED_PANDA_FACE =
  "M100 31C137 31 161 49 169 80C171 88 177 93 179 98Q180 101 174 101Q179 106 177 110Q175 114 168 116Q170 117 172 117C166 128 140 143 100 143C60 143 34 128 28 117Q30 117 32 116Q25 114 23 110Q21 106 26 101Q20 101 21 98C23 93 29 88 31 80C39 49 63 31 100 31Z";
const RED_PANDA_TAIL =
  "M115 184C140 189 148 177 149 158C150 144 158 136 171 136C186 136 196 149 194 166Q193 174 189 179L193 176C190 193 174 203 160 207L166 208C157 216 132 216 114 207Z";

function RedPandaCritter({
  uid,
  mood,
  crop,
  reaction,
  onTap,
}: {
  uid: string;
  mood: CritterMood;
  crop: "full" | "bust" | "head";
  reaction: CritterReaction | null;
  onTap: () => void;
}) {
  const id = (name: string) => `${uid}-${name}`;
  const url = (name: string) => `url(#${id(name)})`;
  return (
    <svg
      className="critter"
      data-id="red-panda"
      data-mood={mood}
      data-crop={crop}
      data-react={reaction ?? undefined}
      viewBox={views[crop]}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      onClick={onTap}
    >
      <defs>
        <clipPath id={id("mask")}>
          <path d={RED_PANDA_FACE} />
        </clipPath>
        <clipPath id={id("rings")}>
          <path d={RED_PANDA_TAIL} />
        </clipPath>
        <radialGradient id={id("fur")} cx=".46" cy=".12" r=".84">
          <stop stopColor="#ff9846" />
          <stop offset=".56" stopColor="#ec682c" />
          <stop offset="1" stopColor="#b8381c" />
        </radialGradient>
        <radialGradient id={id("sienna")} gradientUnits="userSpaceOnUse" cx="63" cy="105" r="36">
          <stop offset=".25" stopColor="#9d2e1a" />
          <stop offset=".57" stopColor="#ab311c" stopOpacity=".83" />
          <stop offset="1" stopColor="#ba351c" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id("ivory")} x2="0" y2="1">
          <stop stopColor="#fffdf3" />
          <stop offset=".68" stopColor="#fff5df" />
          <stop offset="1" stopColor="#ffe1bf" />
        </linearGradient>
        <linearGradient id={id("cocoa")} x2=".25" y2="1">
          <stop stopColor="#6d4236" />
          <stop offset="1" stopColor="#382027" />
        </linearGradient>
        <linearGradient id={id("knit")} x2=".25" y2="1">
          <stop stopColor="#56d6b0" />
          <stop offset=".65" stopColor="#21ae94" />
          <stop offset="1" stopColor="#118777" />
        </linearGradient>
        <linearGradient id={id("iris")} x2="0" y2="1">
          <stop offset=".35" stopColor="#29171c" />
          <stop offset="1" stopColor="#844231" />
        </linearGradient>
        <g id={id("ear")}>
          <path d="M39 83C25 70 21 46 26 28C29 16 35 12 44 13C57 14 70 26 78 44L54 80Z" fill={url("ivory")} stroke="#572925" strokeWidth="3.5" />
          <path d="M40 70C33 58 30 35 38 28C45 22 60 34 67 50L54 65Z" fill="#c35b37" />
          <path d="M41 66C35 53 34 39 40 35C44 32 54 38 60 49Z" fill="#77302a" />
          <path d="M32 67Q30 54 33 44Q35 52 39 54Q38 48 42 44Q43 51 50 55L44 70Z" fill="#fff2d8" />
          <path d="M33 27Q36 18 45 20" fill="none" stroke="#fff" strokeWidth="3.5" />
        </g>
        <g id={id("brow")} fill="#fff8e3">
          <path d="M57 70C59 64 66 58 75 59Q72 60 71 62C82 60 87 69 81 74C77 77 72 73 66 73C61 73 55 77 57 70Z" />
        </g>
        <g id={id("eye")}>
          <ellipse cx="0" cy="0" rx="10.2" ry="11.7" fill={url("iris")} stroke="#361b1d" strokeWidth="1.9" />
          <ellipse cy="-1.5" rx="8.6" ry="9.3" fill="#25161b" />
          <path d="M-7 6Q-3 12 4 9Q-3 10-7 6Z" fill="#fda760" />
          <circle cx="-3.3" cy="-4.8" r="3.7" fill="#fffdf6" />
          <circle cx="4.6" cy="4.3" r="1.6" fill="#ffdfb3" />
        </g>
        <g id={id("whiskers")} fill="none" stroke="#84432c" strokeWidth="1.65">
          <path d="M43 110Q32 106 17 108M41 116Q30 116 21 121" />
        </g>
      </defs>
      {crop === "full" && <ellipse className="cr-shadow" cx="106" cy="217" rx="67" ry="7" fill="#a65525" opacity=".14" />}
      <g className="cr-all">
        <g className="cr-tail">
          <path d={RED_PANDA_TAIL} fill="#f78339" />
          <g clipPath={url("rings")}>
            <path d="M145 145Q162 163 199 152V125H145Z" fill="#87332a" />
            <path d="M143 154Q169 176 200 166L200 180Q164 185 143 167ZM144 173Q158 193 188 195L175 206Q149 199 137 181Z" fill="#bf4324" />
            <path d="M109 175L149 153C157 216 184 181 196 158Q170 230 109 217Z" fill="#682324" opacity=".18" />
            <path d="M162 144Q168 139 175 141" fill="none" stroke="#bd5732" strokeWidth="3.5" />
          </g>
          <path d={RED_PANDA_TAIL} fill="none" stroke="#552525" strokeWidth="3.5" />
        </g>
        {mood === "idle" ? (
          <g className="cr-arm cr-arm-l">
            <path d="M65 145C55 148 47 162 45 173C43 184 50 191 58 191C67 191 71 184 70 174Q70 167 73 164" fill={url("cocoa")} stroke="#31191d" strokeWidth="3.6" />
          </g>
        ) : (
          <g className="cr-arm cr-arm-l" style={{ transformOrigin: "34px 149px" }}>
            <path d="M73 148C53 155 43 153 39 143Q37 136 32 136C29 129 22 128 18 132C13 130 8 134 8 140C4 145 8 155 13 161C25 175 47 178 72 173Z" fill={url("cocoa")} stroke="#331b20" strokeWidth="3.6" />
            <g transform="translate(-6 2) rotate(-19 29 146)" fill="#f69883">
              <ellipse cx="21" cy="141" rx="2.7" ry="3.4" transform="rotate(-22 21 141)" />
              <ellipse cx="29" cy="137.5" rx="2.8" ry="3.5" />
              <ellipse cx="37" cy="141" rx="2.7" ry="3.4" transform="rotate(22 37 141)" />
              <path d="M21 152C21 149 26 144 29 144C33 144 37 149 37 152C37 157 32 155 29 155C26 155 21 157 21 152Z" />
            </g>
            <path d="M36 166Q44 169 56 168" stroke="#341921" strokeWidth="2.2" fill="none" />
          </g>
        )}
        <g className="cr-body">
          <path d="M65 144C56 158 52 180 58 195C51 202 48 213 59 217Q72 221 83 217Q91 215 92 207Q100 209 108 207Q109 215 117 217Q128 221 141 217C152 213 149 202 142 195C148 180 144 158 135 144L100 124Z" fill={url("cocoa")} stroke="#31191d" strokeWidth="3.8" />
          <path d="M71 180C72 167 91 163 100 163C120 163 129 178 126 188C123 198 115 201 100 201C80 201 69 192 71 180Z" fill="#86503b" opacity=".48" />
          <path d="M59 205Q64 199 74 202M140 205Q135 199 126 202" fill="none" stroke="#78483b" strokeWidth="3.2" />
          <path d="M62 216Q61 213 63 210M70 218Q69 215 71 212M138 216Q139 213 137 210M130 218Q131 215 129 212" fill="none" stroke="#2d171b" strokeWidth="2.3" />
          <g className="cr-arm cr-arm-r">
            <path d="M135 145C145 148 153 162 155 173C157 184 150 191 142 191C133 191 129 184 130 174Q130 167 127 164" fill={url("cocoa")} stroke="#31191d" strokeWidth="3.6" />
            <path d="M143 158Q148 164 149 171" fill="none" stroke="#85503b" strokeWidth="3.3" />
            <path d="M141 190L140 186M148 188L147 184" fill="none" stroke="#2d171b" strokeWidth="2.2" />
          </g>
          <g className="cr-scarf">
            <path d="M76 142C65 152 62 170 68 184Q77 188 88 181C82 169 87 156 96 148Z" fill="#159783" stroke="#233633" strokeWidth="3" />
            <path d="M67 173Q74 175 83 171M68 178Q76 180 84 176" fill="none" stroke="#ffecbf" strokeWidth="2.3" />
            <path d="M60 127C48 136 48 149 61 154C79 161 107 161 134 154C148 150 151 136 139 125L93 117Z" fill={url("knit")} stroke="#29332e" strokeWidth="3.4" />
            <path d="M58 133Q82 148 140 131C127 154 73 154 58 133Z" fill="#095e5e" opacity=".48" />
            <path d="M90 154Q123 154 139 143" fill="none" stroke="#7ce2bd" strokeWidth="2.8" />
            <path d="M62 143Q64 153 76 155" fill="none" stroke="#087669" strokeWidth="2.5" />
          </g>
        </g>
        <g className="cr-head">
          <g transform="rotate(3 100 140)">
            <g className="cr-ear cr-ear-l"><use href={`#${id("ear")}`} /></g>
            <g transform="translate(200) scale(-1 1)">
              <g className="cr-ear cr-ear-r"><use href={`#${id("ear")}`} /></g>
            </g>
            <path d={RED_PANDA_FACE} fill={url("fur")} />
            <g clipPath={url("mask")}>
              <circle cx="63" cy="105" r="36" fill={url("sienna")} />
              <circle cx="63" cy="105" r="36" fill={url("sienna")} transform="translate(200) scale(-1 1)" />
              <path d="M23 68Q35 66 45 77Q44 73 41 70C54 75 61 85 55 95C48 104 47 116 60 123C57 113 67 109 76 105C88 100 83 88 100 88C117 88 112 100 124 105C133 109 143 113 140 123C153 116 152 104 145 95C139 85 146 75 159 70Q156 73 155 77Q165 66 177 68L188 150H12Z" fill={url("ivory")} />
              <path d="M19 100C36 124 60 127 73 128Q70 126 69 123C81 135 119 136 131 123Q130 126 127 128C144 127 168 121 181 100V154H19Z" fill="#f3b582" opacity=".4" />
              <path d="M49 58Q60 45 79 41" fill="none" stroke="#ffae5b" strokeWidth="4" />
              <ellipse cx="85" cy="40" rx="2.4" ry="1.9" fill="#ffae5b" />
            </g>
            <path d={RED_PANDA_FACE} fill="none" stroke="#592626" strokeWidth="3.5" />
            <use href={`#${id("brow")}`} />
            <use href={`#${id("brow")}`} transform="translate(200) scale(-1 1)" />
            <g className="cr-eyes">
              <g className="cr-eye"><use href={`#${id("eye")}`} x="70" y="92" /></g>
              <g className="cr-eye"><use href={`#${id("eye")}`} x="130" y="92" /></g>
            </g>
            <g className="cr-happy" fill="none" stroke={ink} strokeWidth="5.2" strokeLinecap="round">
              <path d="M60 95q10-14 20 0" />
              <path d="M120 95q10-14 20 0" />
            </g>
            <g className="cr-brow-check" fill="none" stroke={ink} strokeWidth="3.5" strokeLinecap="round">
              <path d="M61 76q9-5 18-1" />
              <path d="M121 79q9-2 18 1" />
            </g>
            <g className="cr-blush" fill="#fa7b62">
              <ellipse cx="39.5" cy="102" rx="9.5" ry="5.5" />
              <ellipse cx="160.5" cy="102" rx="9.5" ry="5.5" />
            </g>
            <use href={`#${id("whiskers")}`} />
            <use href={`#${id("whiskers")}`} transform="translate(200) scale(-1 1)" />
            <path d="M89.5 103C89.5 96 110.5 96 110.5 103C110.5 107 104 112 100 112C96 112 89.5 107 89.5 103Z" fill="#331b1d" />
            <ellipse cx="96.5" cy="102.2" rx="3.7" ry="1.65" fill="#946858" transform="rotate(-12 96.5 102.2)" />
            <path className="cr-smile" d="M100 110V115M87 115C89 121 96 121 100 115C104 121 111 121 113 115" fill="none" stroke="#482023" strokeWidth="3.1" />
            <ellipse className="cr-mouth-listen" cx="100" cy="117" rx="5.5" ry="6" fill="#8c2b2a" stroke={ink} strokeWidth="2.6" />
            <path className="cr-mouth-check" d="M92 117q8-3.5 16 1" fill="none" stroke={ink} strokeWidth="3.4" strokeLinecap="round" />
            <g className="cr-laugh">
              <path d="M88 113h24c0 12-5 18-12 18s-12-6-12-18Z" fill="#8c2b2a" stroke={ink} strokeWidth="2.4" strokeLinejoin="round" />
              <path d="M93 126c3-4 11-4 14 0-2 3-4 5-7 5s-5-2-7-5Z" fill="#f58b86" />
            </g>
            <g className="cr-leaf">
              <path d="M99 36Q103 29 100 17" stroke="#264b30" strokeWidth="5.8" fill="none" />
              <path d="M100 23C83 27 73 18 70 5Q69 2 73 2C90 0 100 9 100 23Z" fill="#77c84c" stroke="#264b30" strokeWidth="3" />
              <path d="M100 21C100 3 111-5 130-4Q133-4 132-1C129 15 117 24 100 21Z" fill="#9cdb53" stroke="#264b30" strokeWidth="3" />
              <path d="M100 23Q95 15 83 11M100 22Q108 11 119 6" fill="none" stroke="#38783b" strokeWidth="2.5" />
              <path d="M109 7Q115 1 123 1" fill="none" stroke="#dcf68a" strokeWidth="3" />
            </g>
          </g>
        </g>
        <g className="cr-wave-lines" fill="none" stroke="#ed9b32" strokeWidth="3.3">
          <path d="M8 126Q4 121 5 115M15 123Q13 120 14 117" />
        </g>
        <g className="cr-sound" fill="none" stroke="#35927a" strokeWidth="3.4" strokeLinecap="round">
          <path d="M29 66q-6 8 0 16" />
          <path d="M21 59q-9 15 0 30" />
        </g>
        <g className="cr-think" fill="#6b5e52">
          <circle className="cr-dot-1" cx="158" cy="45" r="3.4" />
          <circle className="cr-dot-2" cx="166" cy="34" r="4.4" />
          <circle className="cr-dot-3" cx="174" cy="21" r="5.5" />
        </g>
      </g>
      <g className="cr-sparks" fill="#f0b63c">
        {[[28, 30], [172, 28], [26, 124], [174, 122]].map(([x, y]) => (
          <path key={`${x}-${y}`} transform={`translate(${x} ${y})`} d="M0-10 2.6-2.6 10 0 2.6 2.6 0 10-2.6 2.6-10 0-2.6-2.6Z" />
        ))}
      </g>
      <g className="cr-react-pop" fill="#f0725c">
        <path transform="translate(34 22) scale(0.85)" d="M0-9 2.4-2.4 9 0 2.4 2.4 0 9-2.4 2.4-9 0-2.4-2.4Z" />
        <path transform="translate(166 22) scale(0.95)" d="M0 7C-9 1-11-7-5-10c3-1 5 1 5 3 0-2 2-4 5-3 6 3 4 11-5 17Z" />
      </g>
    </svg>
  );
}

export function Critter({ id, mood = "idle", crop = "full" }: CritterProps) {
  const clip = useId();
  const skin = skins[id];
  const skull = skulls[id];
  const [reaction, setReaction] = useState<CritterReaction | null>(null);
  const timer = useRef(0);
  const shownMood = useRef(mood);

  const react = useCallback((kind: CritterReaction) => {
    window.clearTimeout(timer.current);
    setReaction(kind);
    timer.current = window.setTimeout(() => setReaction(null), reactMs[kind]);
  }, []);

  useEffect(() => {
    if (shownMood.current !== "cheer" && mood === "cheer") react("done");
    shownMood.current = mood;
  }, [mood, react]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  if (id === "red-panda") {
    return <RedPandaCritter uid={clip} mood={mood} crop={crop} reaction={reaction} onTap={() => react("tap")} />;
  }

  const limb = (d: string) => (
    <>
      <path d={d} stroke={id === "panda" ? skin.limb : skin.edge} strokeWidth="21" strokeLinecap="round" fill="none" />
      <path d={d} stroke={skin.limb} strokeWidth="16" strokeLinecap="round" fill="none" />
    </>
  );

  const wide = id === "frog";
  const pose = leftArms[mood];
  const leftArm = <g className="cr-arm cr-arm-l">{limb(pose.path)}</g>;
  const hasProp = Boolean(props[id]);
  const rightArm = (
    <g className="cr-arm cr-arm-r">
      {limb(mood === "cheer" && !hasProp ? "M136 160Q166 146 166 112" : "M136 162q10 10 8 20")}
      <g className="cr-prop">{props[id]}</g>
    </g>
  );

  return (
    <svg
      className="critter"
      data-id={id}
      data-mood={mood}
      data-crop={crop}
      data-react={reaction ?? undefined}
      viewBox={views[crop]}
      aria-hidden="true"
      focusable="false"
      onClick={() => react("tap")}
    >
      <clipPath id={clip}>
        <path d={skull} />
      </clipPath>
      {crop === "full" && <ellipse className="cr-shadow" cx="100" cy="219" rx="50" ry="7" fill="rgb(60 30 10 / 0.16)" />}
      <g className="cr-all">
        <g className="cr-tail">{tails[id]}</g>
        {!wide && rightArm}
        {!pose.inFront && leftArm}
        <g className="cr-body">
          <ellipse cx="77" cy="207" rx="19" ry="12" fill={skin.limb} stroke={skin.edge} strokeWidth="3" />
          <ellipse cx="123" cy="207" rx="19" ry="12" fill={skin.limb} stroke={skin.edge} strokeWidth="3" />
          {!wide && (
            <g fill={skin.pad} opacity="0.65">
              <ellipse cx="77" cy="208" rx="7" ry="4.5" />
              <ellipse cx="123" cy="208" rx="7" ry="4.5" />
            </g>
          )}
          <path
            d="M62 158c-2-28 78-28 76 0 10 34-4 52-38 52s-48-18-38-52Z"
            fill={skin.fur}
            stroke={skin.edge}
            strokeWidth="3"
          />
          <ellipse cx="100" cy="184" rx="25" ry="21" fill={skin.belly} />
          {id === "panda" && <path d="M60 160c10-22 70-22 80 0-22 10-58 10-80 0Z" fill={skin.limb} />}
          {chest[id]}
        </g>
        <g className="cr-head">
          {ears[id]}
          <path d={skull} fill={skin.fur} />
          <g clipPath={`url(#${clip})`}>
            {markings[id]}
            <path d="M24 106c18 33 134 33 152 0v44H24Z" fill={skin.edge} opacity="0.12" />
          </g>
          <path d={skull} fill="none" stroke={skin.edge} strokeWidth="3" />
          {!wide && <ellipse cx="100" cy="112" rx="24.5" ry="17" fill={skin.muzzle} />}
          <g className="cr-blush" fill="#f2705f">
            <ellipse cx="48" cy={wide ? 105 : 111} rx="10.5" ry="6.5" />
            <ellipse cx="152" cy={wide ? 105 : 111} rx="10.5" ry="6.5" />
          </g>
          <Eyes id={id} dark={skin.darkFace} />
          {wide ? (
            <g fill={skin.edge}>
              <circle cx="94" cy="91" r="2.2" />
              <circle cx="106" cy="91" r="2.2" />
            </g>
          ) : (
            <g>
              <path
                d="M91.5 101.5c4-3 13-3 17 0 1.5 4-5 9-8.5 9s-10-5-8.5-9Z"
                fill={id === "bunny" || id === "calico-cat" ? "#e9807a" : ink}
              />
              <ellipse cx="97.5" cy="103.5" rx="2.8" ry="1.5" fill="#fff" opacity="0.45" />
            </g>
          )}
          <g transform={wide ? "translate(100 0) scale(1.65 1) translate(-100 -8)" : undefined}>
            <path
              className="cr-smile"
              d="M88 114q6 8 12 0 6 8 12 0"
              fill="none"
              stroke={ink}
              strokeWidth="3.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <ellipse className="cr-mouth-listen" cx="100" cy="117" rx="5.5" ry="6" fill="#8c2b2a" stroke={ink} strokeWidth="2.6" />
            <path
              className="cr-mouth-check"
              d="M92 117q8-3.5 16 1"
              fill="none"
              stroke={ink}
              strokeWidth="3.6"
              strokeLinecap="round"
            />
            <g className="cr-laugh">
              <path d="M86 112h28c0 14-6 21-14 21s-14-7-14-21Z" fill="#8c2b2a" stroke={ink} strokeWidth="2.5" strokeLinejoin="round" />
              <path d="M92 127c4-5 12-5 16 0-2 4-5 6-8 6s-6-2-8-6Z" fill="#f58b86" />
            </g>
          </g>
          {crown[id]}
        </g>
        {wide && rightArm}
        {pose.inFront && leftArm}
        <g className="cr-wave-lines" fill="none" stroke="#f0b63c" strokeWidth="3.2" strokeLinecap="round">
          <path d="M24 108q-4 7 0 14" />
          <path d="M17 104q-5 11 0 22" />
        </g>
        <g className="cr-wave-lines" fill="none" stroke="#ed9b32" strokeWidth="3.3">
          <path d="M8 126Q4 121 5 115M15 123Q13 120 14 117" />
        </g>
        <g className="cr-sound" fill="none" stroke="#35927a" strokeWidth="3.4" strokeLinecap="round">
          <path d="M29 66q-6 8 0 16" />
          <path d="M21 59q-9 15 0 30" />
        </g>
        <g className="cr-think" fill="#6b5e52">
          <circle className="cr-dot-1" cx="158" cy="45" r="3.4" />
          <circle className="cr-dot-2" cx="166" cy="34" r="4.4" />
          <circle className="cr-dot-3" cx="174" cy="21" r="5.5" />
        </g>
      </g>
      <g className="cr-sparks" fill="#f0b63c">
        {[[28, 30], [172, 28], [26, 124], [174, 122]].map(([x, y]) => (
          <path
            key={`${x}-${y}`}
            transform={`translate(${x} ${y})`}
            d="M0-10 2.6-2.6 10 0 2.6 2.6 0 10-2.6 2.6-10 0-2.6-2.6Z"
          />
        ))}
      </g>
      <g className="cr-react-pop" fill="#f0725c">
        <path transform="translate(34 22) scale(0.85)" d="M0-9 2.4-2.4 9 0 2.4 2.4 0 9-2.4 2.4-9 0-2.4-2.4Z" />
        <path transform="translate(166 22) scale(0.95)" d="M0 7C-9 1-11-7-5-10c3-1 5 1 5 3 0-2 2-4 5-3 6 3 4 11-5 17Z" />
      </g>
    </svg>
  );
}
