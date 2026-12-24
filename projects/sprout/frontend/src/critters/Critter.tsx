import { useId, type ReactNode } from "react";
import type { AvatarId } from "../../../src/contracts/table.ts";
import { props } from "./props";
import "./critters.css";

export type CritterMood = "idle" | "wave" | "listen" | "check" | "cheer";

interface Skin {
  fur: string;
  edge: string;
  limb: string;
  belly: string;
  muzzle: string;
  darkFace?: boolean;
}

const ink = "#2b1a16";
const cream = "#fff4e3";

const skins: Record<AvatarId, Skin> = {
  "red-panda": { fur: "#e2713d", edge: "#a94722", limb: "#4d2b23", belly: "#5c342a", muzzle: cream },
  "brown-bear": { fur: "#b5764a", edge: "#80492a", limb: "#a3663c", belly: "#efd3aa", muzzle: "#f5dfbd" },
  "formosan-bear": { fur: "#443a3e", edge: "#241d20", limb: "#372e32", belly: "#4d4247", muzzle: "#d8b48d", darkFace: true },
  "calico-cat": { fur: "#fff8ec", edge: "#c9a888", limb: "#fff8ec", belly: "#ffffff", muzzle: "#ffffff" },
  shiba: { fur: "#eda552", edge: "#b06c24", limb: "#e79a45", belly: "#fff6e6", muzzle: "#fff6e6" },
  panda: { fur: "#fffdf8", edge: "#b9ac9c", limb: "#3a3233", belly: "#ffffff", muzzle: "#ffffff" },
  frog: { fur: "#79c06c", edge: "#417f3d", limb: "#6cb360", belly: "#eaf6cd", muzzle: "#a8da93" },
  bunny: { fur: "#fbf1e9", edge: "#cdb09f", limb: "#fbf1e9", belly: "#ffffff", muzzle: "#ffffff" },
};

const skull = "M100 38C146 38 170 62 170 93c0 31-28 49-70 49S30 124 30 93C30 62 54 38 100 38Z";

const mirror = (part: ReactNode) => (
  <>
    <g className="cr-ear cr-ear-l">{part}</g>
    <g transform="matrix(-1 0 0 1 200 0)">
      <g className="cr-ear cr-ear-r">{part}</g>
    </g>
  </>
);

const roundEar = (fill: string, edge: string, inner: string) =>
  mirror(
    <>
      <circle cx="52" cy="49" r="21" fill={fill} stroke={edge} strokeWidth="3" />
      <circle cx="54" cy="52" r="11" fill={inner} />
    </>,
  );

const pointEar = (fill: string, edge: string, inner: string) =>
  mirror(
    <>
      <path d="M38 74C32 46 34 26 42 20c8-4 28 10 40 26Z" fill={fill} stroke={edge} strokeWidth="3" strokeLinejoin="round" />
      <path d="M46 60c-4-14-3-26 1-28 5-1 13 7 20 16Z" fill={inner} />
    </>,
  );

const ears: Record<AvatarId, ReactNode> = {
  "red-panda": mirror(
    <>
      <path d="M36 78C24 52 24 30 34 24c12-6 34 6 46 22Z" fill="#c5582b" stroke="#a94722" strokeWidth="3" strokeLinejoin="round" />
      <path d="M43 66c-8-16-8-29-2-32 7-3 19 5 28 16Z" fill={cream} />
    </>,
  ),
  "brown-bear": roundEar("#b5764a", "#80492a", "#f0b99a"),
  "formosan-bear": mirror(
    <>
      <circle cx="44" cy="50" r="23" fill="#443a3e" stroke="#241d20" strokeWidth="3" />
      <circle cx="46" cy="53" r="12" fill="#8a6f68" />
    </>,
  ),
  "calico-cat": (
    <>
      <g className="cr-ear cr-ear-l">
        <path d="M38 74C32 46 34 26 42 20c8-4 28 10 40 26Z" fill="#f09a45" stroke="#c26a1e" strokeWidth="3" strokeLinejoin="round" />
        <path d="M46 60c-4-14-3-26 1-28 5-1 13 7 20 16Z" fill="#ffc9b8" />
      </g>
      <g transform="matrix(-1 0 0 1 200 0)">
        <g className="cr-ear cr-ear-r">
          <path d="M38 74C32 46 34 26 42 20c8-4 28 10 40 26Z" fill="#54413d" stroke="#38292a" strokeWidth="3" strokeLinejoin="round" />
          <path d="M46 60c-4-14-3-26 1-28 5-1 13 7 20 16Z" fill="#ffc9b8" />
        </g>
      </g>
    </>
  ),
  shiba: pointEar("#eda552", "#b06c24", "#fff0dc"),
  panda: roundEar("#3a3233", "#241d1e", "#57494a"),
  frog: mirror(
    <>
      <circle cx="62" cy="46" r="24" fill="#79c06c" stroke="#417f3d" strokeWidth="3" />
      <circle cx="62" cy="45" r="16" fill="#fffef6" />
    </>,
  ),
  bunny: mirror(
    <>
      <path d="M58 56C40 30 38-4 54-8c17-3 28 26 30 54Z" fill="#fbf1e9" stroke="#cdb09f" strokeWidth="3" strokeLinejoin="round" />
      <path d="M63 44C54 24 51 4 57 2c8-1 14 19 16 38Z" fill="#f9bfb8" />
    </>,
  ),
};

const markings: Record<AvatarId, ReactNode> = {
  "red-panda": (
    <>
      <path d="M22 96c14-8 30-4 38 10 5 12 2 28-6 40H20Z" fill={cream} />
      <path d="M178 96c-14-8-30-4-38 10-5 12-2 28 6 40h34Z" fill={cream} />
      <path d="M64 100c-6 10-8 22-4 34" stroke="#b9512a" strokeWidth="9" strokeLinecap="round" fill="none" />
      <path d="M136 100c6 10 8 22 4 34" stroke="#b9512a" strokeWidth="9" strokeLinecap="round" fill="none" />
      <ellipse cx="70" cy="71" rx="13" ry="7" fill={cream} transform="rotate(-14 70 71)" />
      <ellipse cx="130" cy="71" rx="13" ry="7" fill={cream} transform="rotate(14 130 71)" />
    </>
  ),
  "brown-bear": null,
  "formosan-bear": null,
  "calico-cat": (
    <>
      <path d="M24 30h62c4 22-8 40-30 46-14 4-26 2-36-2Z" fill="#f09a45" />
      <path d="M176 26h-58c-2 18 8 36 30 42 12 3 22 2 32-2Z" fill="#54413d" />
      <path d="M30 104h16M28 114l18-2M170 104h-16M172 114l-18-2" stroke="#c9a888" strokeWidth="2.5" strokeLinecap="round" />
    </>
  ),
  shiba: (
    <>
      <path d="M22 92c22-6 42 4 50 18 4 12 0 26-10 40H22Z" fill="#fff6e6" />
      <path d="M178 92c-22-6-42 4-50 18-4 12 0 26 10 40h40Z" fill="#fff6e6" />
      <ellipse cx="72" cy="71" rx="8" ry="5.5" fill="#fff6e6" transform="rotate(-12 72 71)" />
      <ellipse cx="128" cy="71" rx="8" ry="5.5" fill="#fff6e6" transform="rotate(12 128 71)" />
    </>
  ),
  panda: (
    <>
      <ellipse cx="69" cy="94" rx="19" ry="23" fill="#3a3233" transform="rotate(28 69 94)" />
      <ellipse cx="131" cy="94" rx="19" ry="23" fill="#3a3233" transform="rotate(-28 131 94)" />
    </>
  ),
  frog: <path d="M20 112c40 22 120 22 160 0v40H20Z" fill="#eaf6cd" />,
  bunny: null,
};

const tails: Record<AvatarId, ReactNode> = {
  "red-panda": (
    <>
      <path d="M128 196c34 8 54-12 46-42" stroke="#a94722" strokeWidth="33" strokeLinecap="round" fill="none" />
      <path d="M128 196c34 8 54-12 46-42" stroke="#e2713d" strokeWidth="27" strokeLinecap="round" fill="none" />
      <path d="M128 196c34 8 54-12 46-42" stroke="#a94722" strokeWidth="27" strokeDasharray="8 13" strokeDashoffset="-14" fill="none" />
    </>
  ),
  "brown-bear": <circle cx="142" cy="194" r="10" fill="#a3663c" stroke="#80492a" strokeWidth="3" />,
  "formosan-bear": <circle cx="142" cy="194" r="9" fill="#372e32" />,
  "calico-cat": (
    <>
      <path d="M132 202c36 4 44-20 32-44" stroke="#c9a888" strokeWidth="17" strokeLinecap="round" fill="none" />
      <path d="M132 202c36 4 44-20 32-44" stroke="#fff8ec" strokeWidth="11" strokeLinecap="round" fill="none" />
      <path d="M170 176c0-6-2-12-6-18" stroke="#54413d" strokeWidth="11" strokeLinecap="round" fill="none" />
    </>
  ),
  shiba: (
    <>
      <path d="M134 194c30 2 40-20 26-32-10-7-20 2-15 11" stroke="#b06c24" strokeWidth="21" strokeLinecap="round" fill="none" />
      <path d="M134 194c30 2 40-20 26-32-10-7-20 2-15 11" stroke="#eda552" strokeWidth="15" strokeLinecap="round" fill="none" />
    </>
  ),
  panda: <circle cx="142" cy="196" r="9" fill="#3a3233" />,
  frog: null,
  bunny: <circle cx="145" cy="194" r="14" fill="#ffffff" stroke="#cdb09f" strokeWidth="3" />,
};

const chest: Partial<Record<AvatarId, ReactNode>> = {
  "red-panda": (
    <>
      <path d="M62 146c20 14 56 14 76 0l3 12c-24 15-58 15-82 0Z" fill="#2f8f70" />
      <path d="M74 158c-6 10-6 20-3 30l15-4c-3-7-2-14 1-21Z" fill="#257a5f" />
    </>
  ),
  "formosan-bear": <path d="M66 156c12 6 24 20 34 30 10-10 22-24 34-30l3 11c-14 7-26 20-37 34-11-14-23-27-37-34Z" fill="#fff3d8" />,
  "calico-cat": (
    <>
      <path d="M64 146c20 12 52 12 72 0l2 9c-22 13-54 13-76 0Z" fill="#c2372d" />
      <circle cx="100" cy="164" r="8" fill="#f3bd3d" stroke="#b67d15" strokeWidth="2" />
      <path d="M95 165h10M100 165v5" stroke="#8c5c0a" strokeWidth="2" strokeLinecap="round" />
    </>
  ),
};

const crown: Partial<Record<AvatarId, ReactNode>> = {
  "red-panda": (
    <g className="cr-leaf">
      <path d="M100 42c0-9 0-14 1-20" stroke="#2f7a45" strokeWidth="5" strokeLinecap="round" fill="none" />
      <path d="M100 24C86 24 76 16 74 4c14-2 25 6 26 20Z" fill="#5cb974" stroke="#2f7a45" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M101 22c2-14 12-22 27-21-1 13-12 22-27 21Z" fill="#7fd48d" stroke="#2f7a45" strokeWidth="2.5" strokeLinejoin="round" />
    </g>
  ),
};

function Eyes({ id, dark }: { id: AvatarId; dark?: boolean }) {
  const onTop = id === "frog";
  const spots = onTop ? [62, 138] : [71, 129];
  const y = onTop ? 46 : 92;
  const happy = id === "panda" || dark ? "#fffdf8" : ink;
  return (
    <>
      <g className="cr-eyes">
        {spots.map((x) => (
          <g key={x} className="cr-eye">
            {(dark || id === "panda") && <ellipse cx={x} cy={y} rx="11.5" ry="13" fill="#fffdf8" />}
            <ellipse cx={x} cy={y} rx="8.5" ry="10.5" fill={ink} />
            <circle cx={x + 3} cy={y - 4} r="3.4" fill="#fff" />
            <circle cx={x - 3} cy={y + 4} r="1.7" fill="#fff" opacity="0.8" />
          </g>
        ))}
      </g>
      <g className="cr-happy" fill="none" stroke={onTop ? ink : happy} strokeWidth="5.5" strokeLinecap="round">
        {spots.map((x) => (
          <path key={x} d={`M${x - 10} ${y + 4}q10-15 20 0`} />
        ))}
      </g>
    </>
  );
}

interface CritterProps {
  id: AvatarId;
  mood?: CritterMood;
  crop?: "full" | "bust" | "head";
}

const leftArms: Record<CritterMood, { path: string; inFront?: boolean }> = {
  idle: { path: "M66 158q-14 10-14 24" },
  wave: { path: "M68 162Q34 166 17 126" },
  cheer: { path: "M68 162Q34 166 17 126" },
  listen: { path: "M66 164Q14 158 28 106", inFront: true },
  check: { path: "M66 164Q46 164 74 143", inFront: true },
};

const views = { full: "0 -14 200 244", bust: "10 -12 180 180", head: "18 4 164 150" };

export function Critter({ id, mood = "idle", crop = "full" }: CritterProps) {
  const clip = useId();
  const skin = skins[id];
  const limb = (d: string) => (
    <>
      <path d={d} stroke={id === "panda" || id === "red-panda" ? skin.limb : skin.edge} strokeWidth="23" strokeLinecap="round" fill="none" />
      <path d={d} stroke={skin.limb} strokeWidth="18" strokeLinecap="round" fill="none" />
    </>
  );
  const wide = id === "frog";
  const pose = leftArms[mood];
  const leftArm = <g className="cr-arm cr-arm-l">{limb(pose.path)}</g>;
  const rightArm = (
    <g className="cr-arm cr-arm-r">
      {limb(mood === "cheer" && !props[id] ? "M132 162Q166 166 183 126" : "M134 158q14 10 14 24")}
      <g className="cr-prop">{props[id]}</g>
    </g>
  );
  return (
    <svg className="critter" data-mood={mood} data-crop={crop} viewBox={views[crop]} aria-hidden="true" focusable="false">
      <clipPath id={clip}>
        <path d={skull} />
      </clipPath>
      {crop === "full" && <ellipse className="cr-shadow" cx="100" cy="219" rx="50" ry="7" fill="rgb(60 30 10 / 0.16)" />}
      <g className="cr-all">
        <g className="cr-tail">{tails[id]}</g>
        <g className="cr-body">
          <ellipse cx="77" cy="207" rx="19" ry="12" fill={skin.limb} stroke={skin.edge} strokeWidth="3" />
          <ellipse cx="123" cy="207" rx="19" ry="12" fill={skin.limb} stroke={skin.edge} strokeWidth="3" />
          <path
            d="M62 164c-2-26 78-26 76 0 10 30-4 46-38 46s-48-16-38-46Z"
            fill={id === "red-panda" ? skin.limb : skin.fur}
            stroke={skin.edge}
            strokeWidth="3"
          />
          <ellipse cx="100" cy="184" rx="25" ry="21" fill={skin.belly} />
          {id === "panda" && <path d="M60 160c10-22 70-22 80 0-22 10-58 10-80 0Z" fill={skin.limb} />}
          {chest[id]}
        </g>
        {!wide && rightArm}
        {!pose.inFront && leftArm}
        <g className="cr-head">
          {ears[id]}
          <path d={skull} fill={skin.fur} />
          <g clipPath={`url(#${clip})`}>
            {markings[id]}
            <path d="M26 104c16 34 132 34 148 0v44H26Z" fill={skin.edge} opacity="0.13" />
            <ellipse cx="76" cy="55" rx="30" ry="11" fill="#fff" opacity={skin.darkFace ? 0.1 : 0.22} transform="rotate(-16 76 55)" />
          </g>
          <path d={skull} fill="none" stroke={skin.edge} strokeWidth="3" />
          {!wide && <ellipse cx="100" cy="112" rx="24" ry="17" fill={skin.muzzle} />}
          <ellipse cx="50" cy="112" rx="10" ry="6.5" fill="#f2705f" opacity="0.42" />
          <ellipse cx="150" cy="112" rx="10" ry="6.5" fill="#f2705f" opacity="0.42" />
          <Eyes id={id} dark={skin.darkFace} />
          {wide ? (
            <g fill={skin.edge}>
              <circle cx="95" cy="90" r="2" />
              <circle cx="105" cy="90" r="2" />
            </g>
          ) : (
            <path d="M91.500 101.500c4-3 13-3 17 0 1.500 4-5 9-8.500 9s-10-5-8.500-9Z" fill={id === "bunny" || id === "calico-cat" ? "#e9807a" : ink} />
          )}
          <g transform={wide ? "translate(100 0) scale(1.7 1) translate(-100 -8)" : undefined}>
            <path className="cr-smile" d="M88 114q6 8 12 0 6 8 12 0" fill="none" stroke={ink} strokeWidth="3.600" strokeLinecap="round" strokeLinejoin="round" />
            <g className="cr-laugh">
              <path d="M86 112h28c0 14-6 21-14 21s-14-7-14-21Z" fill="#8c2b2a" stroke={ink} strokeWidth="2.500" strokeLinejoin="round" />
              <path d="M92 127c4-5 12-5 16 0-2 4-5 6-8 6s-6-2-8-6Z" fill="#f58b86" />
            </g>
          </g>
          {crown[id]}
        </g>
        {wide && rightArm}
        {pose.inFront && leftArm}
      </g>
      <g className="cr-sparks" fill="#f0b63c">
        {[[26, 40], [176, 34], [14, 108], [188, 112]].map(([x, y]) => (
          <path key={`${x}`} transform={`translate(${x} ${y})`} d="M0-10 2.600-2.600 10 0 2.600 2.600 0 10-2.600 2.600-10 0-2.600-2.600Z" />
        ))}
      </g>
    </svg>
  );
}
