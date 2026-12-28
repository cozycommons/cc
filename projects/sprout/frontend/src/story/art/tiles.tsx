import type { ReactNode } from "react";
import { Balloon, Bust, Burst, Dots, ink, Mark, noFill, outline, paint, Scribble, skins, Steam, thin } from "./kit";

const shadow = (rx = 34, cy = 104) => <ellipse cx="60" cy={cy} rx={rx} ry="7" fill={paint.shade} />;
const at = (x: number, y: number, node: ReactNode, s = 1) => <g transform={`translate(${x} ${y}) scale(${s})`}>{node}</g>;

/** An open hand, fingers up, drawn around its palm. */
const hand = (skin: string = skins.light) => (
  <g>
    <path d="M-12 14c-4-8-4-18-2-30 1-5 7-4 7 1v-12c0-5 7-5 7 0v-2c0-5 7-5 7 0v4c0-5 7-4 7 1v22c0 12-4 20-12 22s-17-1-21-6Z" fill={skin} {...outline} />
    <path d="M-7-15v9M0-27v19M7-25v17" {...noFill} strokeWidth="2" />
  </g>
);

const liftDoor = (
  <g>
    <rect x="22" y="14" width="76" height="92" rx="4" fill={paint.steel} {...outline} />
    <rect x="28" y="20" width="26" height="86" fill="#eef1f3" {...thin} />
    <rect x="66" y="20" width="26" height="86" fill="#eef1f3" {...thin} />
    <rect x="54" y="20" width="12" height="86" fill={paint.night} />
  </g>
);

const dumpling = (x: number, y: number) => (
  <g transform={`translate(${x} ${y})`}>
    <path d="M-15 6c0-13 6-18 15-18s15 5 15 18Z" fill={paint.cream} {...thin} />
    <path d="M-10-5q3 4 5-2 3 5 5-1 3 5 5 0 2 4 5 3" {...noFill} strokeWidth="1.8" />
  </g>
);

const bowl = (fill: string, steam = true) => (
  <g>
    {steam && <Steam x={56} y={46} />}
    <ellipse cx="60" cy="58" rx="36" ry="10" fill={fill} {...outline} />
    <path d="M24 58c2 26 16 38 36 38s34-12 36-38" fill={paint.cream} {...outline} />
    <path d="M44 96h32" stroke={ink} strokeWidth="5" strokeLinecap="round" />
    <path d="M30 70q30 12 60 0" fill="none" stroke={paint.red} strokeWidth="3" />
  </g>
);

const lunchBox = (hot: boolean) => (
  <g>
    {hot && <Steam x={54} y={44} />}
    <rect x="20" y="52" width="80" height="44" rx="8" fill={paint.cream} {...outline} />
    <path d="M20 66h80" stroke={ink} strokeWidth="3" />
    <rect x="28" y="72" width="30" height="17" rx="4" fill={paint.white} {...thin} />
    <circle cx="74" cy="80" r="8" fill={paint.orange} {...thin} />
    <path d="M86 73l8 12" stroke={paint.leaf} strokeWidth="6" strokeLinecap="round" />
    {!hot && <path d="M30 40l6 6m0-6l-6 6M56 34l6 6m0-6l-6 6M82 40l6 6m0-6l-6 6" stroke={paint.water} strokeWidth="3" strokeLinecap="round" />}
  </g>
);

const iceCream = (
  <g>
    <path d="M44 60l16 44 16-44Z" fill={paint.wood} {...outline} />
    <path d="M48 70l20 14M54 84l14-22M70 70l-14 16" stroke={paint.woodDark} strokeWidth="2" />
    <circle cx="60" cy="46" r="20" fill={paint.pink} {...outline} />
    <path d="M40 54q6 8 12 0t12 0 16-2" fill={paint.pink} {...thin} />
    <circle cx="60" cy="24" r="5" fill={paint.red} {...thin} />
    <path d="M50 38q4-6 10-6" stroke={paint.white} strokeWidth="3" strokeLinecap="round" fill="none" />
  </g>
);

const shoppingBag = (
  <g>
    <path d="M30 46h60l6 54H24Z" fill={paint.mustard} {...outline} />
    <path d="M44 46c0-22 32-22 32 0" {...noFill} />
    <path d="M40 66h40" stroke={paint.cream} strokeWidth="4" strokeLinecap="round" />
  </g>
);

const moon = <path d="M70 18a30 30 0 1 0 26 44 24 24 0 1 1-26-44Z" fill={paint.mustard} {...outline} />;

const tick = <path d="M34 62l18 18 36-40" fill="none" stroke={paint.jade} strokeWidth="12" strokeLinecap="round" strokeLinejoin="round" />;
const cross = <path d="M38 38l44 44M82 38L38 82" fill="none" stroke={paint.red} strokeWidth="12" strokeLinecap="round" />;

export const tiles = {
  "t-hold-door": (
    <>
      {liftDoor}
      {at(60, 66, hand(), 1.15)}
      <Burst x={60} y={30} r={11} />
    </>
  ),
  "t-call": (
    <>
      {shadow(30)}
      {at(60, 62, <Bust top={paint.cream} hair="side" face="smile" tie={ink} />, 0.9)}
      <path d="M92 44l-6-22" stroke={ink} strokeWidth="13" strokeLinecap="round" />
      <path d="M92 44l-6-22" stroke={paint.cream} strokeWidth="8" strokeLinecap="round" />
      <ellipse cx="84" cy="18" rx="18" ry="4.5" fill={paint.steel} {...thin} />
      <path d="M74 16c0-10 20-10 20 0Z" fill={paint.steel} {...thin} />
    </>
  ),
  "t-thanks": (
    <>
      {shadow(30)}
      {at(60, 62, <Bust top={paint.jade} hair="short" face="beam" blush />, 0.9)}
      <path d="M86 30c-5-8-16-2-10 7l10 9 10-9c6-9-5-15-10-7Z" fill={paint.red} {...thin} />
    </>
  ),
  "t-through": (
    <>
      {shadow(40)}
      {at(26, 70, <Bust top={paint.navy} hair="bob" face="flat" />, 0.62)}
      {at(94, 70, <Bust top={paint.plum} hair="short" face="flat" />, 0.62)}
      <path d="M60 104V34" stroke={paint.red} strokeWidth="9" strokeLinecap="round" />
      <path d="M44 50l16-18 16 18" fill="none" stroke={paint.red} strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  "t-stop": (
    <>
      {shadow(38)}
      <path d="M22 50c0-10 6-14 14-14h48c8 0 14 4 14 14v34H22Z" fill={paint.cream} {...outline} />
      <path d="M22 62h76" stroke={paint.red} strokeWidth="8" />
      <rect x="30" y="42" width="22" height="14" rx="3" fill={paint.sky} {...thin} />
      <rect x="58" y="42" width="32" height="14" rx="3" fill={paint.sky} {...thin} />
      <circle cx="40" cy="86" r="9" fill={ink} />
      <circle cx="80" cy="86" r="9" fill={ink} />
      <circle cx="40" cy="86" r="3.5" fill={paint.steel} />
      <circle cx="80" cy="86" r="3.5" fill={paint.steel} />
      <path d="M104 104V22" stroke={ink} strokeWidth="4" strokeLinecap="round" />
      <circle cx="104" cy="22" r="11" fill={paint.red} {...thin} />
      <path d="M98 22h12" stroke={paint.white} strokeWidth="4" strokeLinecap="round" />
    </>
  ),
  "t-gift": (
    <>
      {shadow(32)}
      <rect x="26" y="50" width="68" height="50" rx="5" fill={paint.red} {...outline} />
      <rect x="20" y="40" width="80" height="16" rx="5" fill={paint.red} {...outline} />
      <path d="M60 40v60M20 48h80" stroke={paint.mustard} strokeWidth="8" />
      <path d="M60 40c-18-22-34-6-14 0ZM60 40c18-22 34-6 14 0Z" fill={paint.mustard} {...thin} />
    </>
  ),
  "t-orange": (
    <>
      {shadow(26)}
      <circle cx="60" cy="66" r="32" fill={paint.orange} {...outline} />
      <path d="M60 34c2-8 8-12 16-12-2 8-8 12-16 12Z" fill={paint.leaf} {...thin} />
      <path d="M60 36v-8" stroke={ink} strokeWidth="3" strokeLinecap="round" />
      <path d="M40 56q4-10 14-13" stroke={paint.cream} strokeWidth="4" strokeLinecap="round" fill="none" opacity="0.8" />
    </>
  ),
  "t-tea": (
    <>
      {shadow(34)}
      <Steam x={50} y={46} />
      <path d="M28 54h52v20c0 14-10 24-26 24s-26-10-26-24Z" fill={paint.cream} {...outline} />
      <path d="M80 60c14-2 16 18 0 18" {...noFill} />
      <ellipse cx="54" cy="55" rx="24" ry="5" fill="#b8703a" {...thin} />
      <path d="M22 102h66" stroke={ink} strokeWidth="5" strokeLinecap="round" />
    </>
  ),
  "t-birthday": (
    <>
      {shadow(34)}
      <rect x="24" y="62" width="72" height="38" rx="8" fill={paint.pink} {...outline} />
      <path d="M24 76q9 8 18 0t18 0 18 0 18 0" fill="none" stroke={paint.cream} strokeWidth="5" />
      <path d="M44 62V46M60 62V42M76 62V46" stroke={paint.mustard} strokeWidth="5" strokeLinecap="round" />
      <path d="M44 40q-4-6 0-10 4 4 0 10ZM60 36q-4-6 0-10 4 4 0 10ZM76 40q-4-6 0-10 4 4 0 10Z" fill={paint.orange} {...thin} />
    </>
  ),
  "t-door": (
    <>
      {shadow(34)}
      <rect x="26" y="16" width="52" height="88" fill={paint.night} {...outline} />
      <path d="M26 16l40 10v82l-40-4Z" fill={paint.wood} {...outline} />
      <circle cx="58" cy="64" r="3.5" fill={paint.mustard} {...thin} />
      {at(88, 62, hand(skins.tan), 0.8)}
    </>
  ),
  "t-red-envelope": (
    <>
      {shadow(26)}
      <rect x="32" y="18" width="56" height="84" rx="7" fill={paint.red} {...outline} />
      <path d="M32 40q28 20 56 0" {...noFill} stroke={paint.redDark} />
      <circle cx="60" cy="56" r="11" fill={paint.mustard} {...thin} />
      <rect x="55" y="51" width="10" height="10" rx="2" fill={paint.red} />
    </>
  ),
  "t-hat": (
    <>
      {shadow(40)}
      <path d="M32 78c0-44 56-44 56 0Z" fill="#2f2a2c" {...outline} />
      <path d="M16 80h88" stroke={ink} strokeWidth="11" strokeLinecap="round" />
      <path d="M33 70h54" stroke={paint.red} strokeWidth="7" />
    </>
  ),
  "t-loud": (
    <>
      {shadow(30)}
      {at(48, 64, <Bust top={paint.navy} hair="short" face="shout" />, 0.8)}
      <path d="M86 40l14-8M90 56h16M86 72l14 8" stroke={paint.red} strokeWidth="5" strokeLinecap="round" />
    </>
  ),
  "t-hum": (
    <>
      {shadow(30)}
      {at(60, 62, <Bust top={paint.red} hair="short" face="flat" />, 0.9)}
      <path d="M88 84q5-6 10 0t10 0" fill="none" stroke={paint.navy} strokeWidth="4" strokeLinecap="round" />
    </>
  ),
  "t-doorbell": (
    <>
      <rect x="40" y="16" width="44" height="70" rx="10" fill={paint.cream} {...outline} />
      <circle cx="62" cy="44" r="13" fill={paint.mustard} {...outline} />
      <path d="M52 96l8-34" stroke={ink} strokeWidth="15" strokeLinecap="round" />
      <path d="M52 96l8-34" stroke={skins.light} strokeWidth="10" strokeLinecap="round" />
      <path d="M92 26l10-8M96 44h12M92 62l10 8" stroke={paint.red} strokeWidth="4.5" strokeLinecap="round" />
    </>
  ),

  "t-friendly": (
    <>
      {shadow(30)}
      {at(60, 62, <Bust top={paint.mustard} hair="bob" face="beam" blush />, 0.9)}
      {at(96, 44, hand(), 0.6)}
    </>
  ),
  "t-nosy": (
    <>
      <rect x="62" y="10" width="48" height="100" fill={paint.wood} {...outline} />
      {at(46, 62, <Bust top={paint.plum} hair="bun" face="puzzled" tilt={-12} />, 0.82)}
      <circle cx="84" cy="34" r="15" fill={paint.sky} {...outline} />
      <path d="M95 45l12 14" stroke={ink} strokeWidth="6" strokeLinecap="round" />
    </>
  ),
  "t-rude": (
    <>
      {shadow(30)}
      {at(60, 62, <Bust top={paint.navy} hair="short" face="worry" />, 0.9)}
      <path d="M84 20l8 10-9 3 10 11" fill="none" stroke={paint.red} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  "t-suit": (
    <>
      {shadow(30)}
      {at(52, 60, <Bust top={paint.navy} hair="side" face="smile" tie={paint.red} glasses />, 0.86)}
      <rect x="76" y="70" width="34" height="26" rx="4" fill={paint.woodDark} {...outline} />
      <path d="M86 70v-6h14v6" {...noFill} />
    </>
  ),
  "t-veg": (
    <>
      {shadow(32)}
      {at(48, 60, <Bust top={paint.pink} hair="bun" face="smile" />, 0.86)}
      <path d="M74 66h34l-4 34H78Z" fill={paint.cream} {...outline} />
      <path d="M82 66c-4-18 4-22 8-22 2 8 0 16-2 22ZM94 66c0-16 8-22 14-20-2 10-6 16-10 20Z" fill={paint.leaf} {...thin} />
      <path d="M90 66l2-16" stroke={paint.orange} strokeWidth="6" strokeLinecap="round" />
    </>
  ),
  "t-kid": (
    <>
      {shadow(28)}
      <rect x="66" y="52" width="34" height="44" rx="9" fill={paint.red} {...outline} />
      <path d="M72 70h22" stroke={paint.cream} strokeWidth="4" strokeLinecap="round" />
      {at(50, 62, <Bust top={paint.cream} hair="kid" face="beam" blush />, 0.84)}
    </>
  ),
  "t-wet": (
    <>
      {shadow(30)}
      {at(60, 64, <Bust top={paint.grey} hair="bob" face="worry" />, 0.88)}
      <path d="M24 22l-5 14M44 12l-5 14M78 12l-5 14M98 22l-5 14M104 52l-5 14M16 54l-5 14" stroke={paint.water} strokeWidth="5" strokeLinecap="round" />
      <path d="M36 60q2 6 0 10M84 60q2 6 0 10" stroke={paint.water} strokeWidth="4" strokeLinecap="round" fill="none" />
    </>
  ),
  "t-yep": (
    <>
      {shadow(30)}
      {at(60, 64, <Bust top={paint.jade} hair="short" face="smile" tilt={8} />, 0.9)}
      <path d="M92 26v18m-7-8l7 8 7-8" fill="none" stroke={paint.jade} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  "t-explain": (
    <>
      {at(34, 74, <Bust top={paint.jade} hair="short" face="talk" />, 0.6)}
      <g transform="translate(46 8)">
        <path d="M6 0h54a8 8 0 0 1 8 8v48a8 8 0 0 1-8 8H24l-14 12 3-12H6a8 8 0 0 1-8-8V8a8 8 0 0 1 8-8Z" fill={paint.white} {...outline} />
        <g transform="translate(33 20)"><Scribble /></g>
        <g transform="translate(33 44)"><Scribble /></g>
      </g>
    </>
  ),
  "t-palm-down": (
    <>
      <path d="M22 34q38-6 76 34" fill="none" stroke={paint.red} strokeWidth="6" strokeLinecap="round" strokeDasharray="1 12" />
      <g transform="translate(70 70) rotate(96)">{hand()}</g>
      <path d="M94 88l8 10m-12 0l12 0 0-12" fill="none" stroke={paint.red} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  "t-cooking": (
    <>
      {shadow(36)}
      <Steam x={56} y={40} />
      <path d="M22 56h76c0 26-14 40-38 40S22 82 22 56Z" fill={paint.navy} {...outline} />
      <path d="M98 60l18-8" stroke={ink} strokeWidth="7" strokeLinecap="round" />
      <ellipse cx="60" cy="56" rx="38" ry="8" fill={paint.cream} {...thin} />
      <circle cx="48" cy="55" r="5" fill={paint.leaf} />
      <circle cx="64" cy="57" r="5" fill={paint.orange} />
      <circle cx="76" cy="54" r="4" fill={paint.red} />
    </>
  ),

  "t-pillow": (
    <>
      {shadow(38)}
      <path d="M22 40c20-8 56-8 76 0 8 14 8 36 0 50-20 8-56 8-76 0-8-14-8-36 0-50Z" fill={paint.cream} {...outline} />
      <path d="M32 48c14-5 42-5 56 0 5 10 5 24 0 34-14 5-42 5-56 0-5-10-5-24 0-34Z" fill="none" stroke={paint.sand} strokeWidth="3" strokeDasharray="6 6" />
      <path d="M22 40l-8-6M98 40l8-6M22 90l-8 6M98 90l8 6" stroke={ink} strokeWidth="3" strokeLinecap="round" />
    </>
  ),
  "t-shoe": (
    <>
      {shadow(38)}
      <path d="M16 84c0-22 12-34 26-30 4 14 20 18 42 20 16 2 22 12 20 22H16Z" fill={paint.red} {...outline} />
      <path d="M16 90h88" stroke={paint.cream} strokeWidth="6" />
      <path d="M46 60l10 8M54 54l10 8" stroke={paint.cream} strokeWidth="4" strokeLinecap="round" />
    </>
  ),
  "t-fridge": (
    <>
      {shadow(30)}
      <rect x="32" y="12" width="56" height="92" rx="8" fill={paint.sky} {...outline} />
      <path d="M32 46h56" stroke={ink} strokeWidth="3" />
      <path d="M42 24v12M42 56v20" stroke={ink} strokeWidth="5" strokeLinecap="round" />
      <path d="M66 68v20M57 73l18 10M75 73l-18 10" stroke={paint.white} strokeWidth="4" strokeLinecap="round" />
    </>
  ),

  "t-ear": (
    <>
      <path d="M44 86c-14-18-12-58 18-62 26-2 34 30 18 44-8 8-6 22-18 26-8 2-14-2-18-8Z" fill={skins.light} {...outline} />
      <path d="M52 58c-4-16 12-26 22-16 6 8-2 14-6 18-4 6 0 14-8 14" {...noFill} />
    </>
  ),
  "t-nose": (
    <>
      <path d="M62 16c0 26-22 40-22 58 0 12 14 14 22 10 8 6 22 4 22-8 0-10-10-14-10-28Z" fill={skins.light} {...outline} />
      <path d="M48 80q4-4 8 0M68 80q4-4 8 0" {...noFill} strokeWidth="2.6" />
    </>
  ),
  "t-hand": <>{at(60, 68, hand(), 1.9)}</>,
  "t-foot": (
    <>
      {shadow(38)}
      <path d="M40 14h26v46c20 6 38 12 40 26 1 8-4 12-12 12H38c-10 0-14-8-10-20 6-16 12-24 12-40Z" fill={skins.light} {...outline} />
      <path d="M92 80q2 8-2 16M82 76q2 10-2 20M72 74q2 12-2 22" {...noFill} strokeWidth="2.4" />
    </>
  ),
  "t-eye": (
    <>
      <path d="M12 62q48-52 96 0-48 46-96 0Z" fill={paint.white} {...outline} />
      <circle cx="60" cy="60" r="19" fill={paint.woodDark} {...outline} />
      <circle cx="60" cy="60" r="8" fill={ink} />
      <circle cx="66" cy="54" r="4" fill={paint.white} />
      <path d="M26 38l-6-10M46 28l-3-12M74 28l3-12M94 38l6-10" stroke={ink} strokeWidth="3" strokeLinecap="round" />
    </>
  ),
  "t-mouth": (
    <>
      <path d="M14 56q22-22 46-8 24-14 46 8-18 40-46 40T14 56Z" fill={paint.red} {...outline} />
      <path d="M22 58q38 10 76 0-14 16-38 16T22 58Z" fill={paint.redDark} {...thin} />
      <path d="M40 62h40v6q-20 6-40 0Z" fill={paint.white} {...thin} />
    </>
  ),
  "t-cap": (
    <>
      {shadow(40)}
      <path d="M22 78c0-42 62-42 62 0Z" fill={paint.mustard} {...outline} />
      <path d="M78 76h30" stroke={ink} strokeWidth="9" strokeLinecap="round" />
      <circle cx="53" cy="44" r="5" fill={paint.red} {...thin} />
      <path d="M22 78h62" stroke={ink} strokeWidth="5" strokeLinecap="round" />
    </>
  ),
  "t-right": <>{tick}</>,
  "t-wrong": <>{cross}</>,
  "t-spoon": (
    <>
      <ellipse cx="60" cy="34" rx="18" ry="24" fill={paint.steel} {...outline} />
      <path d="M60 58v46" stroke={ink} strokeWidth="11" strokeLinecap="round" />
      <path d="M60 58v46" stroke={paint.steel} strokeWidth="6" strokeLinecap="round" />
      <path d="M52 26q2-8 8-10" stroke={paint.white} strokeWidth="3" strokeLinecap="round" fill="none" />
    </>
  ),

  "t-silent": (
    <>
      {shadow(30)}
      {at(60, 64, <Bust top={paint.jade} hair="short" face="smile" />, 0.9)}
      <path d="M84 24h20M84 34h14" stroke={paint.grey} strokeWidth="4" strokeLinecap="round" strokeDasharray="2 8" />
    </>
  ),
  "t-bow": (
    <>
      {shadow(30)}
      {at(56, 70, <Bust top={paint.jade} hair="short" face="sleepy" tilt={34} />, 0.84)}
      <path d="M96 30q10 12 4 26" fill="none" stroke={paint.red} strokeWidth="5" strokeLinecap="round" />
      <path d="M92 50l8 8 8-9" fill="none" stroke={paint.red} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  "t-wave": (
    <>
      {shadow(30)}
      {at(52, 64, <Bust top={paint.jade} hair="short" face="talk" />, 0.86)}
      {at(96, 40, hand(), 0.7)}
      <path d="M78 22q4-6 10-6M108 22q4 4 4 10" fill="none" stroke={paint.red} strokeWidth="4" strokeLinecap="round" />
    </>
  ),
  "t-hot-lunch": <>{shadow(42)}{lunchBox(true)}</>,
  "t-cold-lunch": <>{shadow(42)}{lunchBox(false)}</>,
  "t-bag": <>{shadow(34)}{shoppingBag}</>,
  "t-no-bag": (
    <>
      {shadow(34)}
      {at(60, 44, <Bust top={paint.jade} hair="short" face="worry" />, 0.62)}
      <rect x="22" y="70" width="34" height="22" rx="5" fill={paint.cream} {...outline} />
      <rect x="58" y="64" width="20" height="30" rx="5" fill={paint.water} {...outline} />
      <circle cx="92" cy="80" r="13" fill={paint.orange} {...outline} />
    </>
  ),
  "t-card": (
    <>
      {shadow(34)}
      <rect x="18" y="34" width="84" height="54" rx="9" fill={paint.jade} {...outline} transform="rotate(-8 60 60)" />
      <g transform="rotate(-8 60 60)">
        <circle cx="40" cy="56" r="10" fill={paint.cream} {...thin} />
        <path d="M58 52h34M58 64h24" stroke={paint.cream} strokeWidth="5" strokeLinecap="round" />
      </g>
    </>
  ),
  "t-empty-hands": (
    <>
      {at(34, 66, hand(), 1.1)}
      <g transform="translate(86 66) scale(-1.1 1.1)">{hand()}</g>
      <path d="M52 22l4 8M68 22l-4 8M60 16v10" stroke={paint.grey} strokeWidth="4" strokeLinecap="round" />
    </>
  ),
  "t-phone-code": (
    <>
      {shadow(24)}
      <rect x="34" y="12" width="52" height="92" rx="10" fill={paint.night} {...outline} />
      <rect x="40" y="22" width="40" height="70" rx="4" fill={paint.white} />
      <path d="M46 34v32M51 34v32M58 34v32M62 34v32M69 34v32M74 34v32" stroke={ink} strokeWidth="2.6" />
      <path d="M46 78h28" stroke={paint.grey} strokeWidth="4" strokeLinecap="round" />
    </>
  ),
  "t-icecream": <>{iceCream}</>,
  "t-melted": (
    <>
      {shadow(40)}
      <Steam x={56} y={40} />
      <path d="M20 94c4-14 20-10 26-20 6-12 22-12 28 0 6 10 24 6 26 20 0 8-80 8-80 0Z" fill={paint.pink} {...outline} />
      <path d="M52 70l10 26 10-26Z" fill={paint.wood} {...thin} transform="rotate(74 62 84)" />
      <circle cx="40" cy="86" r="4.5" fill={paint.red} {...thin} />
    </>
  ),
  "t-coins": (
    <>
      {shadow(38)}
      <ellipse cx="46" cy="84" rx="24" ry="9" fill={paint.mustard} {...outline} />
      <ellipse cx="46" cy="74" rx="24" ry="9" fill={paint.mustard} {...outline} />
      <ellipse cx="46" cy="64" rx="24" ry="9" fill={paint.mustard} {...outline} />
      <rect x="62" y="38" width="46" height="26" rx="4" fill={paint.leaf} {...outline} transform="rotate(14 85 51)" />
      <circle cx="85" cy="51" r="7" fill={paint.cream} {...thin} />
    </>
  ),

  "t-dumplings": (
    <>
      {shadow(44)}
      <Steam x={56} y={36} />
      <ellipse cx="60" cy="88" rx="46" ry="12" fill={paint.white} {...outline} />
      {dumpling(40, 78)}
      {dumpling(80, 78)}
      {dumpling(60, 66)}
    </>
  ),
  "t-soup": <>{shadow(40)}{bowl("#e9a24a")}</>,
  "t-sugar": (
    <>
      {shadow(32)}
      <rect x="34" y="42" width="52" height="56" rx="14" fill={paint.white} {...outline} />
      <rect x="38" y="28" width="44" height="14" rx="6" fill={paint.mustard} {...outline} />
      <rect x="44" y="72" width="15" height="15" rx="3" fill={paint.paper} {...thin} />
      <rect x="62" y="68" width="15" height="15" rx="3" fill={paint.paper} {...thin} />
      <rect x="53" y="54" width="15" height="15" rx="3" fill={paint.cream} {...thin} />
    </>
  ),
  "t-ask": (
    <>
      <g transform="translate(22 18)">
        <path d="M8 0h60a10 10 0 0 1 10 10v44a10 10 0 0 1-10 10H34L16 82l4-18H8A10 10 0 0 1-2 54V10A10 10 0 0 1 8 0Z" fill={paint.white} {...outline} />
        <g transform="translate(38 33)"><Mark size={46} fill={paint.jade}>?</Mark></g>
      </g>
    </>
  ),
  "t-kiss": (
    <>
      <path d="M60 100C20 72 12 48 26 32c12-12 28-6 34 8 6-14 22-20 34-8 14 16 6 40-34 68Z" fill={paint.red} {...outline} />
      <path d="M36 44q4-10 14-10" stroke={paint.pink} strokeWidth="5" strokeLinecap="round" fill="none" />
    </>
  ),
  "t-pause": (
    <>
      {shadow(30)}
      {at(60, 66, <Bust top={paint.white} hair="side" face="shock" blush tie={ink} />, 0.9)}
      <g transform="translate(74 4)"><Balloon x={0} y={0} w={34} h={24}><Dots /></Balloon></g>
    </>
  ),
  "t-lift-lay": (
    <>
      <path d="M12 96h96" stroke={ink} strokeWidth="5" strokeLinecap="round" />
      <path d="M20 74q24-56 44-34t34 46" fill="none" stroke={paint.jade} strokeWidth="6" strokeLinecap="round" strokeDasharray="1 12" />
      <g transform="translate(88 80) rotate(90)">{hand()}</g>
      <g transform="translate(34 46) rotate(20) scale(0.7)" opacity="0.45">{hand()}</g>
    </>
  ),
  "t-chop": (
    <>
      <path d="M12 96h96" stroke={ink} strokeWidth="5" strokeLinecap="round" />
      <g transform="translate(42 58) rotate(150) scale(0.9)">{hand()}</g>
      <g transform="translate(84 58) rotate(150) scale(0.9)">{hand()}</g>
      <path d="M30 20l14 22M72 20l14 22" stroke={paint.red} strokeWidth="6" strokeLinecap="round" />
      <Burst x={34} y={98} r={8} colour={paint.red} />
      <Burst x={78} y={98} r={8} colour={paint.red} />
    </>
  ),
  "t-cup-ear": (
    <>
      {shadow(30)}
      {at(54, 64, <Bust top={paint.white} hair="side" face="puzzled" tie={ink} tilt={-10} />, 0.88)}
      <g transform="translate(92 52) rotate(-20) scale(0.7)">{hand()}</g>
    </>
  ),

  "t-said-back": (
    <>
      {at(36, 76, <Bust top={paint.mustard} hair="bob" face="talk" />, 0.6)}
      {at(90, 76, <Bust top={paint.jade} hair="short" face="beam" />, 0.6)}
      <g transform="translate(30 8)"><Balloon x={0} y={0} w={40} h={26}><Dots /></Balloon></g>
    </>
  ),
  "t-laughed": (
    <>
      {shadow(30)}
      {at(60, 64, <Bust top={paint.mustard} hair="bob" face="laugh" blush />, 0.9)}
      <path d="M20 30l8 6M16 46h10M100 30l-8 6M104 46H94" stroke={paint.red} strokeWidth="4.5" strokeLinecap="round" />
    </>
  ),
  "t-puzzled": (
    <>
      {shadow(30)}
      {at(56, 64, <Bust top={paint.mustard} hair="bob" face="puzzled" tilt={10} />, 0.9)}
      <g transform="translate(98 26)"><Mark size={34} fill={paint.red}>?</Mark></g>
    </>
  ),
  "t-not-yet": (
    <>
      {moon}
      <path d="M22 92h76" stroke={ink} strokeWidth="5" strokeLinecap="round" />
      <path d="M24 92V72h52c10 0 16 8 16 20" fill={paint.sky} {...outline} />
      <rect x="28" y="62" width="24" height="14" rx="6" fill={paint.cream} {...thin} />
      <path d="M28 26h12l-12 12h12" fill="none" stroke={paint.navy} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
} satisfies Record<`t-${string}`, ReactNode>;

export type TileId = keyof typeof tiles;
export const tileParts = { hand, dumpling, bowl, lunchBox, iceCream, shoppingBag, liftDoor };
