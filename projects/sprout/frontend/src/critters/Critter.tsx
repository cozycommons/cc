import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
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
  "red-panda": { fur: "#e2713d", edge: "#9e401d", limb: "#4d2b23", belly: "#663a2f", muzzle: cream, pad: "#8d584b" },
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
      <path d="M35 78C23 50 24 27 34 21c12-6 35 7 47 24Z" fill="#c5582b" stroke="#9e401d" strokeWidth="3" strokeLinejoin="round" />
      <path d="M41 68c-8-18-8-33-1-36 8-4 21 5 30 18Z" fill={cream} />
      <path d="M46 62c-3-9-2-16 2-19 4-2 10 3 15 10Z" fill="#f3d6bc" />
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
      <path d="M20 96c16-9 34-4 41 11 5 11 2 26-6 39H18Z" fill={cream} />
      <path d="M180 96c-16-9-34-4-41 11-5 11-2 26 6 39h37Z" fill={cream} />
      <path d="M63 98c-6 11-8 23-4 36" stroke="#a64420" strokeWidth="9.5" strokeLinecap="round" fill="none" />
      <path d="M137 98c6 11 8 23 4 36" stroke="#a64420" strokeWidth="9.5" strokeLinecap="round" fill="none" />
      <ellipse cx="70" cy="70" rx="13.5" ry="7.2" fill={cream} transform="rotate(-14 70 70)" />
      <ellipse cx="130" cy="70" rx="13.5" ry="7.2" fill={cream} transform="rotate(14 130 70)" />
      <path d="M90 42q5 7 10 2 5 5 10-2" stroke="#c5582b" strokeWidth="3.5" strokeLinecap="round" fill="none" />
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
      <path d="M128 196c35 9 56-13 47-44" stroke="#9e401d" strokeWidth="34" strokeLinecap="round" fill="none" />
      <path d="M128 196c35 9 56-13 47-44" stroke="#e2713d" strokeWidth="28" strokeLinecap="round" fill="none" />
      <path d="M128 196c35 9 56-13 47-44" stroke="#9e401d" strokeWidth="28" strokeDasharray="8 13" strokeDashoffset="-12" fill="none" />
      <circle cx="174" cy="151" r="13.5" fill="#4d2b23" />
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
      <path d="M62 146c20 14 56 14 76 0l3 13c-24 15-58 15-82 0Z" fill="#2f8f70" stroke="#1f634d" strokeWidth="2" strokeLinejoin="round" />
      <path d="M74 158c-6 11-6 21-3 31l15-4c-3-7-2-15 1-22Z" fill="#257a5f" stroke="#1f634d" strokeWidth="2" strokeLinejoin="round" />
      <path d="M76 154c14 6 34 6 48 0" stroke="#78d4b2" strokeWidth="2" strokeLinecap="round" fill="none" opacity="0.65" />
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
  interactive?: boolean;
  label?: string;
  reaction?: CritterReaction;
  reactKey?: number | string;
  onReact?: (kind: CritterReaction) => void;
}

const leftArms: Record<CritterMood, { path: string; inFront?: boolean }> = {
  idle: { path: "M66 158q-14 10-14 24" },
  wave: { path: "M66 158Q26 148 26 98", inFront: true },
  cheer: { path: "M66 158Q24 148 22 96", inFront: true },
  listen: { path: "M66 160Q18 148 30 92", inFront: true },
  check: { path: "M66 164Q44 160 76 138", inFront: true },
};

const views = { full: "0 -14 200 244", bust: "10 -12 180 180", head: "10 -6 180 162" };

const reactMs: Record<CritterReaction, number> = { tap: 660, done: 980 };

export function Critter({
  id,
  mood = "idle",
  crop = "full",
  interactive,
  label,
  reaction,
  reactKey,
  onReact,
}: CritterProps) {
  const clip = useId();
  const skin = skins[id];
  const skull = skulls[id];
  const [activeReact, setActiveReact] = useState<{ kind: CritterReaction; nonce: number } | null>(null);
  const timer = useRef<number | null>(null);
  const prevMood = useRef<CritterMood>(mood);
  const prevReactKey = useRef<number | string | undefined>(reactKey);
  const onReactRef = useRef(onReact);
  onReactRef.current = onReact;

  const trigger = useCallback((kind: CritterReaction) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    setActiveReact((current) => ({ kind, nonce: (current?.nonce ?? 0) + 1 }));
    onReactRef.current?.(kind);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setActiveReact(null);
    }, reactMs[kind]);
  }, []);

  useEffect(() => {
    if (prevMood.current !== "cheer" && mood === "cheer") trigger("done");
    prevMood.current = mood;
  }, [mood, trigger]);

  useEffect(() => {
    if (reactKey !== undefined && reactKey !== prevReactKey.current) trigger(reaction ?? "done");
    prevReactKey.current = reactKey;
  }, [reactKey, reaction, trigger]);

  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  const handleClick = () => {
    if (interactive === false) return;
    trigger("tap");
  };

  const handleKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (!interactive) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      trigger("tap");
    }
  };

  const limb = (d: string) => (
    <>
      <path d={d} stroke={id === "panda" || id === "red-panda" ? skin.limb : skin.edge} strokeWidth="23" strokeLinecap="round" fill="none" />
      <path d={d} stroke={skin.limb} strokeWidth="18" strokeLinecap="round" fill="none" />
    </>
  );

  const wide = id === "frog";
  const pose = leftArms[mood];
  const leftArm = <g className="cr-arm cr-arm-l">{limb(pose.path)}</g>;
  const hasProp = Boolean(props[id]);
  const rightArm = (
    <g className="cr-arm cr-arm-r">
      {limb(mood === "cheer" && !hasProp ? "M134 158Q176 148 178 96" : "M134 158q14 10 14 24")}
      <g className="cr-prop">{props[id]}</g>
    </g>
  );

  const clickable = interactive !== false;

  return (
    <svg
      className="critter"
      data-id={id}
      data-mood={mood}
      data-crop={crop}
      data-react={activeReact?.kind}
      data-react-nonce={activeReact?.nonce}
      data-interactive={interactive ? "true" : undefined}
      viewBox={views[crop]}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive ? (label ?? `${id.replace("-", " ")} buddy`) : undefined}
      aria-hidden={interactive ? undefined : true}
      focusable={interactive ? "true" : "false"}
      onClick={clickable ? handleClick : undefined}
      onKeyDown={interactive ? handleKeyDown : undefined}
    >
      <clipPath id={clip}>
        <path d={skull} />
      </clipPath>
      {crop === "full" && <ellipse className="cr-shadow" cx="100" cy="219" rx="50" ry="7" fill="rgb(60 30 10 / 0.16)" />}
      <g className="cr-all">
        <g className="cr-tail">{tails[id]}</g>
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
            <path d="M24 106c18 33 134 33 152 0v44H24Z" fill={skin.edge} opacity="0.14" />
            <ellipse cx="76" cy="56" rx="30" ry="10.5" fill="#fff" opacity={skin.darkFace ? 0.1 : 0.24} transform="rotate(-15 76 56)" />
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
        <g className="cr-wave-lines" fill="none" stroke="#f0b63c" strokeWidth="3.5" strokeLinecap="round">
          <path d="M18 82q-4 8 0 16" />
          <path d="M11 76q-6 14 0 28" />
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
