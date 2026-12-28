import type { ReactNode } from "react";
import { Balloon, Burst, Dots, Floor, ink, Mark, noFill, outline, paint, Person, skins, Steam, thin, Tick, type Face, type PersonProps } from "./kit";
import { tileParts } from "./tiles";

type PhoneFace = "smile" | "beam" | "shout" | "yuck" | "worry" | "laugh" | "sly";

function PhoneFaceMarks({ face }: { face: PhoneFace }) {
  const eyes = <><circle cx="-8" cy="-6" r="3" fill={ink} /><circle cx="8" cy="-6" r="3" fill={ink} /></>;
  const arcs = <path d="M-12-5q4-6 8 0M4-5q4-6 8 0" {...noFill} strokeWidth="2.6" />;
  switch (face) {
    case "smile": return <>{eyes}<path d="M-7 5q7 7 14 0" {...noFill} strokeWidth="2.6" /></>;
    case "beam": return <>{arcs}<path d="M-9 4q9 11 18 0Z" fill={paint.red} {...thin} /></>;
    case "shout": return <>{eyes}<path d="M-8 3h16q0 12-8 12t-8-12Z" fill={paint.red} {...thin} /></>;
    case "yuck": return <><path d="M-13-9l7 3-7 3M13-9l-7 3 7 3" {...noFill} strokeWidth="2.4" /><path d="M-8 8q4-5 8 0t8 0" {...noFill} strokeWidth="2.6" /></>;
    case "worry": return <>{eyes}<path d="M-13-13l8 3M13-13l-8 3" {...noFill} strokeWidth="2.2" /><path d="M-7 10q3-4 7 0t7 0" {...noFill} strokeWidth="2.6" /></>;
    case "laugh": return <>{arcs}<path d="M-9 3h18q0 13-9 13t-9-13Z" fill={paint.red} {...thin} /></>;
    case "sly": return <><path d="M-12-6h8M4-6h8" {...noFill} strokeWidth="2.8" /><path d="M-4 6q6 4 10-2" {...noFill} strokeWidth="2.6" /></>;
  }
}

interface PhoneProps {
  x: number;
  y: number;
  s?: number;
  face?: PhoneFace;
  left?: readonly [number, number];
  right?: readonly [number, number];
  tint?: string;
  rotate?: number;
  legs?: boolean;
  className?: string;
  children?: ReactNode;
}

/** The phone that hides, drawn standing on `y`. It is about 78 units tall. */
export function Phone({ x, y, s = 1, face = "smile", left = [-32, -30], right = [32, -30], tint = paint.cream, rotate = 0, legs = true, className, children }: PhoneProps) {
  const arm = (from: number, to: readonly [number, number]) => (
    <>
      <path d={`M${from}-40L${to[0]} ${to[1]}`} stroke={ink} strokeWidth="6" strokeLinecap="round" />
      <circle cx={to[0]} cy={to[1]} r="4.6" fill={paint.mustard} {...thin} />
    </>
  );
  return (
    <g transform={`translate(${x} ${y}) rotate(${rotate}) scale(${s})`}>
      <g className={className}>
        {legs && <ellipse cx="0" cy="1" rx="24" ry="5" fill={paint.shade} />}
        {legs && <path d="M-9-10v10M9-10v10M-15 0h8M7 0h8" stroke={ink} strokeWidth="5" strokeLinecap="round" />}
        {arm(-20, left)}
        {arm(20, right)}
        <rect x="-22" y="-78" width="44" height="70" rx="10" fill={paint.night} {...outline} />
        <rect x="-17" y="-70" width="34" height="52" rx="5" fill={tint} />
        <circle cx="0" cy="-13" r="2" fill={paint.steel} />
        <g transform="translate(0 -44)"><PhoneFaceMarks face={face} /></g>
        {children}
      </g>
    </g>
  );
}

function Room({ children, wall = "#fde9cf", floor = "#e8cfa4" }: { children: ReactNode; wall?: string; floor?: string }) {
  return (
    <>
      <Floor y={186} colour={floor} wall={wall} />
      <rect x="22" y="26" width="60" height="50" rx="5" fill={paint.sky} {...outline} />
      <path d="M52 26v50M22 51h60" stroke={ink} strokeWidth="2.4" />
      <ellipse cx="160" cy="214" rx="120" ry="14" fill={paint.pink} opacity="0.55" />
      {children}
    </>
  );
}

const kid = (props: Partial<PersonProps> & Pick<PersonProps, "x" | "y">) => (
  <Person s={0.82} top={paint.red} legs={paint.navy} hair="kid" blush {...props} />
);
const dad = (props: Partial<PersonProps> & Pick<PersonProps, "x" | "y">) => (
  <Person top={paint.navy} legs="#5c6270" hair="side" glasses {...props} />
);

const bigPillow = (x: number, y: number, rotate = 0, className?: string) => (
  <g transform={`translate(${x} ${y}) rotate(${rotate})`}>
    <g className={className}>
      <path d="M-58-22c20-8 96-8 116 0 8 12 8 32 0 44-20 8-96 8-116 0-8-12-8-32 0-44Z" fill={paint.cream} {...outline} />
      <path d="M-46-14c16-5 76-5 92 0 5 8 5 20 0 28-16 5-76 5-92 0-5-8-5-20 0-28Z" fill="none" stroke={paint.sand} strokeWidth="3" strokeDasharray="6 6" />
    </g>
  </g>
);

const ring = (cx: number, cy: number, r: number) => (
  <circle className="sa-ring" cx={cx} cy={cy} r={r} fill="none" stroke={paint.mustard} strokeWidth="5" strokeDasharray="3 10" strokeLinecap="round" />
);

const ears = (
  <>
    <path d="M-19-90c-9-2-9 14 0 12" fill={skins.light} {...outline} />
    <path d="M19-90c9-2 9 14 0 12" fill={skins.light} {...outline} />
  </>
);

/** Dad, close up, pointing at one thing and calling it another. */
function DadPoints({ at, face = "flat" }: { at: "ear" | "mouth" | "nose" | "shoe"; face?: Face }) {
  const hand = { ear: [34, -80], mouth: [13, -68], nose: [12, -78], shoe: [28, -116] } as const;
  const spot = { ear: [25, -84, 11], mouth: [0, -77, 8], nose: [0, -83, 6], shoe: [-2, -112, 24] } as const;
  const [cx, cy, r] = spot[at];
  return (
    <>
      <rect width="320" height="240" fill="#fde9cf" />
      <circle cx="160" cy="112" r="96" fill={paint.cream} />
      <Person x={160} y={at === "shoe" ? 300 : 282} s={2} top={paint.navy} hair="side" glasses face={face} hat={at === "shoe" ? "shoe" : "none"} right={hand[at]} left={[-26, -24]} behind={ears}>
        <path d="M-1-86q-4 5 1 6" {...noFill} strokeWidth="1.8" />
        <circle className="sa-ring" cx={cx} cy={cy} r={r} fill="none" stroke={paint.mustard} strokeWidth="2.6" strokeDasharray="1.5 5" strokeLinecap="round" />
      </Person>
    </>
  );
}

const shelves = (
  <>
    <rect width="320" height="240" fill="#eef6f1" />
    <rect x="0" y="20" width="320" height="96" fill="#dfeee6" />
    <path d="M0 52h320M0 84h320M0 116h320" stroke={ink} strokeWidth="3" />
    {[14, 44, 74, 104, 216, 246, 276].map((x, i) => (
      <g key={x}>
        <rect x={x} y="26" width="22" height="26" rx="4" fill={[paint.red, paint.mustard, paint.water, paint.pink][i % 4]} {...thin} />
        <rect x={x + 3} y="60" width="18" height="24" rx="8" fill={[paint.leaf, paint.orange, paint.plum][i % 3]} {...thin} />
        <rect x={x} y="94" width="24" height="22" rx="3" fill={[paint.cream, paint.sky, paint.mustard][i % 3]} {...thin} />
      </g>
    ))}
  </>
);

const microwave = (open: boolean) => (
  <g transform="translate(10 96)">
    <rect width="78" height="50" rx="6" fill={paint.steel} {...outline} />
    <rect x="7" y="8" width="46" height="34" rx="4" fill={open ? paint.mustard : paint.night} {...thin} />
    <circle cx="65" cy="16" r="4" fill={paint.red} {...thin} />
    <path d="M60 30h10M60 38h10" stroke={ink} strokeWidth="2.6" strokeLinecap="round" />
  </g>
);

const counter = (on?: ReactNode) => (
  <>
    <rect x="-4" y="166" width="328" height="80" fill={paint.jade} {...outline} />
    <rect x="-4" y="166" width="328" height="16" fill="#58b49b" {...thin} />
    <rect x="246" y="132" width="62" height="36" rx="5" fill={paint.night} {...outline} />
    <rect x="254" y="138" width="46" height="14" rx="3" fill={paint.leaf} />
    {on}
  </>
);

const clerk = (props: Partial<PersonProps>) => (
  <Person x={176} y={204} s={1.1} top={paint.cream} hat="cap" hair="short" apron={paint.mustard} {...props} />
);

/** A tile's drawing, placed inside a scene. */
const prop = (x: number, y: number, s: number, node: ReactNode, className?: string) => (
  <g transform={`translate(${x} ${y}) scale(${s}) translate(-60 -60)`}>
    <g className={className}>{node}</g>
  </g>
);

const shopper = (face: Face, extra: Partial<PersonProps> = {}) => (
  <Person x={44} y={250} s={1.2} top={paint.jade} hair="short" face={face} {...extra} />
);

interface ShopProps {
  face?: Face;
  hands?: Partial<Pick<PersonProps, "left" | "right" | "tilt">>;
  held?: ReactNode;
  says?: "?" | "!" | "dots" | null;
  on?: ReactNode;
  open?: boolean;
  me?: ReactNode;
}

function Shop({ face = "smile", hands = {}, held, says = null, on, open = false, me }: ShopProps) {
  return (
    <>
      {shelves}
      {microwave(open)}
      {clerk({ face, ...hands, children: held })}
      {counter(on)}
      {says && (
        <Balloon x={214} y={22} w={40} h={28}>
          {says === "dots" ? <Dots /> : <Mark size={22} fill={says === "?" ? paint.jade : paint.red}>{says}</Mark>}
        </Balloon>
      )}
      {me}
    </>
  );
}

function Restaurant({ children }: { children: ReactNode }) {
  return (
    <>
      <rect width="320" height="240" fill="#fbe6d2" />
      <rect y="150" width="320" height="90" fill="#b9d8cc" />
      <path d="M0 150h320" stroke={ink} strokeWidth="3" />
      {[40, 280].map((x) => (
        <g key={x}>
          <path d={`M${x} 0v20`} stroke={ink} strokeWidth="2.6" />
          <ellipse cx={x} cy="44" rx="20" ry="24" fill={paint.red} {...outline} />
          <path d={`M${x - 10} 22h20M${x - 10} 66h20`} stroke={paint.mustard} strokeWidth="5" strokeLinecap="round" />
          <path d={`M${x} 68v12`} stroke={paint.mustard} strokeWidth="3" strokeLinecap="round" />
        </g>
      ))}
      {children}
      <path d="M-10 240v-34c0-8 6-12 14-12h312c8 0 14 4 14 12v34Z" fill={paint.white} {...outline} />
      <path d="M0 208h320" stroke={paint.red} strokeWidth="4" opacity="0.7" />
      <path d="M26 222l44-6M28 228l44-6" stroke={paint.woodDark} strokeWidth="3" strokeLinecap="round" />
      <ellipse cx="284" cy="222" rx="18" ry="6" fill={paint.cream} {...thin} />
    </>
  );
}

const waiter = (props: Partial<PersonProps>) => (
  <Person x={150} y={226} s={1.22} top={paint.white} legs={paint.night} hair="side" tie={ink} apron={paint.night} {...props} />
);

const tray = (item: ReactNode, tilt = 0) => (
  <g transform={`translate(46 -64) rotate(${tilt})`}>
    <ellipse cx="0" cy="0" rx="36" ry="6.5" fill={paint.steel} {...outline} />
    <g transform="translate(0 -34) scale(0.62) translate(-60 -60)" className="sa-pop">{item}</g>
  </g>
);

const smallPillow = (
  <>
    <path d="M22 40c20-8 56-8 76 0 8 14 8 36 0 50-20 8-56 8-76 0-8-14-8-36 0-50Z" fill={paint.cream} {...outline} />
    <path d="M32 48c14-5 42-5 56 0 5 10 5 24 0 34-14 5-42 5-56 0-5-10-5-24 0-34Z" fill="none" stroke={paint.sand} strokeWidth="3" strokeDasharray="6 6" />
  </>
);
const smallDumplings = (
  <>
    <Steam x={56} y={46} />
    <ellipse cx="60" cy="92" rx="46" ry="12" fill={paint.white} {...outline} />
    {tileParts.dumpling(40, 82)}
    {tileParts.dumpling(80, 82)}
    {tileParts.dumpling(60, 70)}
  </>
);
const smallSugar = (
  <>
    <rect x="34" y="42" width="52" height="56" rx="14" fill={paint.white} {...outline} />
    <rect x="38" y="28" width="44" height="14" rx="6" fill={paint.mustard} {...outline} />
    <rect x="44" y="72" width="15" height="15" rx="3" fill={paint.paper} {...thin} />
    <rect x="62" y="68" width="15" height="15" rx="3" fill={paint.paper} {...thin} />
    <rect x="53" y="54" width="15" height="15" rx="3" fill={paint.cream} {...thin} />
  </>
);

const serves = (item: ReactNode) => (
  <Restaurant>
    {waiter({ face: "smile", right: [46, -62], left: [-22, -40], className: "sa-in-right", children: tray(item) })}
  </Restaurant>
);

export const homeScenes = {
  "p-wave": (
    <Room>
      <Phone x={160} y={206} s={1.5} face="beam" right={[36, -70]} className="sa-bob" />
      <Burst x={226} y={84} r={11} colour={paint.mustard} />
    </Room>
  ),
  "p-shout": (
    <Room>
      {kid({ x: 150, y: 212, s: 1.25, face: "shout", left: [-14, -72], right: [14, -72], className: "sa-bob" })}
      <path className="sa-sound" d="M206 74q14 22 0 44M224 62q22 34 0 68M242 50q30 46 0 92" fill="none" stroke={paint.red} strokeWidth="5" strokeLinecap="round" />
    </Room>
  ),
  "p-here": (
    <Room>
      <Phone x={160} y={196} s={1.5} face="shout" left={[-38, -72]} right={[38, -72]} className="sa-hop" />
      <Burst x={160} y={44} r={14} colour={paint.red} />
    </Room>
  ),
  "p-dark": (
    <>
      <rect width="320" height="240" fill="#1d1b2b" />
      <path d="M20 64c60-26 220-26 280 0" fill="none" stroke="#4a4763" strokeWidth="5" strokeLinecap="round" strokeDasharray="10 12" />
      <g className="sa-blink">
        <ellipse cx="136" cy="134" rx="14" ry="19" fill={paint.white} />
        <ellipse cx="184" cy="134" rx="14" ry="19" fill={paint.white} />
        <circle cx="140" cy="138" r="6.5" fill={ink} />
        <circle cx="188" cy="138" r="6.5" fill={ink} />
      </g>
      <path d="M146 174q14-10 28 0" fill="none" stroke={paint.white} strokeWidth="4.5" strokeLinecap="round" />
    </>
  ),
  "p-stink": (
    <Room>
      <Phone x={112} y={206} s={1.25} face="yuck" left={[-34, -66]} right={[34, -66]} legs={false} className="sa-shiver" />
      <g transform="translate(60 92) scale(1.5)">
        <path d="M16 84c0-22 12-34 26-30 4 14 20 18 42 20 16 2 22 12 20 22H16Z" fill={paint.red} {...outline} />
        <path d="M16 90h88" stroke={paint.cream} strokeWidth="6" />
        <path d="M46 60l10 8M54 54l10 8" stroke={paint.cream} strokeWidth="4" strokeLinecap="round" />
      </g>
      <path className="sa-steam" d="M204 132q-8-10 0-20t0-20M236 150q-8-10 0-20t0-20M176 96q-8-10 0-20t0-20" fill="none" stroke="#8fae4e" strokeWidth="5" strokeLinecap="round" />
    </Room>
  ),
  "p-cold": (
    <Room wall="#e6f1f5" floor="#cfe1e6">
      <rect x="28" y="30" width="110" height="174" rx="12" fill={paint.sky} {...outline} />
      <path d="M28 92h110" stroke={ink} strokeWidth="3" />
      <path d="M46 50v26M46 108v40" stroke={ink} strokeWidth="6" strokeLinecap="round" />
      <Phone x={206} y={206} s={1.35} face="worry" left={[-24, -50]} right={[24, -50]} tint="#d6ecf5" className="sa-shiver" />
      {[[176, 52], [252, 76], [276, 150], [160, 110]].map(([x, y]) => (
        <path key={`${x}${y}`} className="sa-twinkle" d={`M${x} ${y - 10}v20M${x - 9} ${y - 5}l18 10M${x + 9} ${y - 5}l-18 10`} stroke={paint.water} strokeWidth="4" strokeLinecap="round" />
      ))}
    </Room>
  ),
  "p-where": (
    <Room>
      {kid({ x: 150, y: 212, s: 1.25, face: "puzzled", right: [22, -98], tilt: 10, className: "sa-tilt" })}
      <g transform="translate(224 70)"><Mark size={40} fill={paint.red}>?</Mark></g>
      <path className="sa-sound" d="M60 120q-12 16 0 32M44 108q-20 28 0 56" fill="none" stroke={paint.jade} strokeWidth="5" strokeLinecap="round" />
    </Room>
  ),
  "p-hide": (
    <Room>
      <Phone x={130} y={206} s={1.4} face="sly" left={[-28, -52]} right={[30, -46]} className="sa-sneak" />
      <path d="M210 196h-40M222 176h-30M214 156h-22" stroke={paint.grey} strokeWidth="5" strokeLinecap="round" strokeDasharray="2 10" />
    </Room>
  ),
  "p-listen": (
    <Room>
      <Phone x={160} y={206} s={1.5} face="smile" right={[30, -62]} className="sa-tilt" />
      <path className="sa-sound" d="M228 96q12 16 0 32M244 84q20 28 0 56" fill="none" stroke={paint.jade} strokeWidth="5" strokeLinecap="round" />
    </Room>
  ),
  "p-found": (
    <Room>
      {bigPillow(196, 96, -18, "sa-lift")}
      <Phone x={196} y={206} s={1.3} face="beam" left={[-36, -66]} right={[36, -66]} className="sa-hop" />
      {kid({ x: 78, y: 214, s: 1.05, face: "beam", right: [40, -96] })}
      <Burst x={250} y={120} r={11} colour={paint.mustard} />
    </Room>
  ),
  "p-pot": (
    <Room>
      <Phone x={276} y={176} s={0.9} face="laugh" left={[-24, -50]} right={[24, -50]} legs={false} className="sa-bob" />
      <path d="M232 240v-70c0-10 10-14 24-14h64v84Z" fill={paint.red} {...outline} />
      {dad({ x: 96, y: 214, face: "puzzled", right: [44, -98], left: [-22, -30], tilt: 10 })}
      <g transform="translate(150 184)">
        <path d="M-30-30h60v20c0 12-10 18-30 18s-30-6-30-18Z" fill={paint.steel} {...outline} />
        <path d="M-40-26h10M30-26h10" stroke={ink} strokeWidth="6" strokeLinecap="round" />
      </g>
      <g transform="translate(142 108) rotate(-12)">
        <ellipse rx="32" ry="7" fill={paint.steel} {...outline} />
        <circle cy="-9" r="5" fill={ink} />
      </g>
    </Room>
  ),
  "p-not-here": (
    <Room>
      {kid({ x: 206, y: 214, s: 1.1, face: "laugh", left: [-40, -60], right: [40, -60], className: "sa-shake" })}
      {dad({ x: 90, y: 214, face: "worry", right: [26, -30], left: [-22, -30] })}
      <g transform="translate(206 60)"><path d="M-14-14l28 28M14-14l-28 28" stroke={paint.red} strokeWidth="8" strokeLinecap="round" /></g>
    </Room>
  ),
  "p-again": (
    <Room>
      <Phone x={160} y={196} s={1.5} face="laugh" left={[-38, -74]} right={[38, -74]} className="sa-hop" />
      <path d="M94 110a70 70 0 0 1 120-30" fill="none" stroke={paint.jade} strokeWidth="6" strokeLinecap="round" />
      <path d="M204 60l12 20-22 2" fill="none" stroke={paint.jade} strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
    </Room>
  ),

  "d-whisper": (
    <Room>
      {dad({ x: 130, y: 214, s: 1.2, face: "sly", tilt: 6 })}
      <Phone x={206} y={126} s={0.8} face="sly" left={[-30, -44]} right={[26, -40]} legs={false} rotate={-10} className="sa-bob" />
      <path d="M176 100q-8 4-10 10M178 112q-6 2-8 8" fill="none" stroke={paint.red} strokeWidth="4" strokeLinecap="round" />
    </Room>
  ),
  "d-ear": <DadPoints at="ear" />,
  "d-mouth": <DadPoints at="mouth" />,
  "d-nose": <DadPoints at="nose" />,
  "d-shoe": <DadPoints at="shoe" />,
  "d-foot": (
    <Room>
      {dad({ x: 124, y: 214, s: 1.2, face: "flat", right: [40, -44], left: [-22, -30] })}
      <path d="M138 190q30-14 56-8" fill="none" stroke={ink} strokeWidth="15" strokeLinecap="round" />
      <path d="M138 190q30-14 56-8" fill="none" stroke="#5c6270" strokeWidth="9" strokeLinecap="round" />
      <g transform="translate(196 166)">
        <path d="M-6 4c16-6 46 2 54 14 4 8-2 13-10 13H4c-10 0-14-10-10-27Z" fill={skins.light} {...outline} />
        <path d="M40 20q2 5-1 10M32 18q2 6-1 12M24 17q2 7-1 13" {...noFill} strokeWidth="2.2" />
        {ring(22, 16, 36)}
      </g>
    </Room>
  ),
  "d-caught": (
    <Room>
      {dad({ x: 120, y: 214, s: 1.2, face: "shock", left: [-36, -88], right: [36, -88], blush: true, className: "sa-shake" })}
      {kid({ x: 240, y: 214, s: 1.05, face: "shout", left: [-44, -70], className: "sa-hop" })}
      <Burst x={196} y={96} r={12} colour={paint.red} />
    </Room>
  ),
  "d-gives-in": (
    <Room>
      {dad({ x: 120, y: 214, s: 1.2, face: "laugh", right: [22, -104], blush: true, className: "sa-nod" })}
      {kid({ x: 240, y: 214, s: 1.05, face: "beam", left: [-30, -30], right: [30, -30], className: "sa-hop" })}
    </Room>
  ),
  "d-right": (
    <Room>
      {dad({ x: 120, y: 214, s: 1.2, face: "beam", left: [-28, -40], right: [8, -98], className: "sa-nod" })}
      {kid({ x: 240, y: 214, s: 1.05, face: "smile", right: [36, -80] })}
      <Balloon x={196} y={52} w={34} h={26}><Tick size={20} colour={paint.jade} /></Balloon>
    </Room>
  ),
  "d-kid-wrong": (
    <Room>
      {kid({ x: 200, y: 214, s: 1.3, face: "beam", hat: "shoe", right: [28, -112] })}
      {dad({ x: 76, y: 214, face: "laugh", right: [40, -76], className: "sa-nod" })}
    </Room>
  ),
  "d-spoon": (
    <Room>
      <rect x="0" y="170" width="320" height="70" fill={paint.wood} {...outline} />
      {kid({ x: 110, y: 250, s: 1.4, face: "sly", right: [44, -92] })}
      <g transform="translate(176 98) rotate(16)">
        <ellipse cx="0" cy="-22" rx="13" ry="18" fill={paint.steel} {...outline} />
        <path d="M0-4v40" stroke={ink} strokeWidth="9" strokeLinecap="round" />
        <path d="M0-4v40" stroke={paint.steel} strokeWidth="4.5" strokeLinecap="round" />
      </g>
      <ellipse cx="250" cy="182" rx="40" ry="9" fill={paint.white} {...outline} />
    </Room>
  ),

  "s-welcome": <Shop face="beam" hands={{ right: [34, -86] }} says="!" />,
  "s-barrage": (
    <Shop
      face="talk"
      hands={{ left: [-36, -60], right: [36, -60] }}
      me={
        <>
          {shopper("worry")}
          <path d="M70 126l-4 12M82 142l-4 12" stroke={paint.water} strokeWidth="5" strokeLinecap="round" className="sa-drip" />
          {[[92, 22, "?"], [128, 60, "?"], [84, 76, "?"], [140, 6, "?"]].map(([x, y, mark], i) => (
            <g key={i} className="sa-fly" style={{ animationDelay: `${i * 0.35}s` }}>
              <Balloon x={Number(x)} y={Number(y)} w={30} h={24} flip><Mark size={18} fill={paint.jade}>{String(mark)}</Mark></Balloon>
            </g>
          ))}
        </>
      }
    />
  ),
  "s-heat": <Shop face="talk" hands={{ left: [-52, -52] }} held={prop(-56, -62, 0.42, tileParts.lunchBox(false))} says="?" open />,
  "s-bag": <Shop face="talk" hands={{ right: [44, -56] }} held={prop(48, -40, 0.42, tileParts.shoppingBag)} says="?" on={prop(100, 150, 0.44, tileParts.lunchBox(true))} />,
  "s-member": (
    <Shop face="talk" hands={{ right: [44, -34] }} says="?" on={<><rect x="206" y="150" width="36" height="24" rx="4" fill={paint.night} {...outline} /><path d="M213 162h22" stroke={paint.leaf} strokeWidth="4" /></>} />
  ),
  "s-code": (
    <Shop
      face="talk"
      hands={{ right: [50, -60] }}
      says="?"
      held={<g transform="translate(50 -64) rotate(30)"><rect x="-8" y="-20" width="16" height="30" rx="5" fill={paint.night} {...outline} /><path d="M-5-22h10" stroke={paint.red} strokeWidth="4" strokeLinecap="round" /></g>}
    />
  ),
  "s-pay": (
    <Shop
      face="smile"
      hands={{ right: [48, -48] }}
      on={
        <g transform="translate(240 88)">
          <path d="M36 40v8" stroke={ink} strokeWidth="6" />
          <rect width="72" height="40" rx="8" fill={paint.night} {...outline} />
          <text x="36" y="21" textAnchor="middle" dominantBaseline="central" fontSize="24" fontWeight="800" fill={paint.leaf} fontFamily="system-ui, sans-serif">75</text>
        </g>
      }
    />
  ),
  "s-icecream": <Shop face="flat" hands={{ left: [-52, -56] }} held={prop(-56, -74, 0.46, tileParts.iceCream)} says="?" open />,
  "s-got-hot": <Shop face="beam" on={prop(104, 146, 0.6, tileParts.lunchBox(true), "sa-pop")} />,
  "s-got-cold": <Shop face="smile" on={prop(104, 146, 0.6, tileParts.lunchBox(false), "sa-pop")} />,
  "s-got-bag": <Shop face="beam" on={prop(104, 138, 0.62, tileParts.shoppingBag, "sa-pop")} />,
  "s-no-bag": (
    <Shop
      face="smile"
      me={
        <>
          {shopper("worry", { left: [-30, -40], right: [34, -40] })}
          <g className="sa-shake">
            <rect x="6" y="166" width="18" height="30" rx="5" fill={paint.water} {...outline} />
            {prop(48, 200, 0.4, tileParts.lunchBox(true))}
            <circle cx="84" cy="188" r="13" fill={paint.orange} {...outline} />
          </g>
        </>
      }
    />
  ),
  "s-member-wait": (
    <Shop face="flat" hands={{ right: [58, -56] }} says="dots" me={shopper("worry", { left: [-18, -40], right: [20, -34], className: "sa-shake" })} />
  ),
  "s-fine": <Shop face="beam" hands={{ right: [30, -30] }} />,
  "s-melted": (
    <Shop
      face="smile"
      open
      on={
        <g transform="translate(96 112) scale(0.62)" className="sa-pop">
          <Steam x={56} y={40} />
          <path d="M20 94c4-14 20-10 26-20 6-12 22-12 28 0 6 10 24 6 26 20 0 8-80 8-80 0Z" fill={paint.pink} {...outline} />
          <circle cx="40" cy="86" r="4.5" fill={paint.red} {...thin} />
        </g>
      }
      me={shopper("shock")}
    />
  ),
  "s-icecream-ok": <Shop face="beam" me={<>{shopper("beam", { right: [40, -84] })}{prop(94, 132, 0.42, tileParts.iceCream, "sa-pop")}</>} />,

  "w-greet": (
    <Restaurant>
      {waiter({ face: "smile", tilt: 12, left: [-10, -40], right: [12, -40], className: "sa-bow" })}
      <Balloon x={206} y={56} w={42} h={28}><Dots /></Balloon>
    </Restaurant>
  ),
  "w-wait": (
    <Restaurant>
      {waiter({ face: "smile", left: [-18, -46], right: [10, -52], className: "sa-bob" })}
      <g transform="translate(140 148)">
        <rect x="-14" y="-18" width="28" height="34" rx="4" fill={paint.cream} {...outline} />
        <path d="M-8-8h16M-8 0h16M-8 8h10" stroke={paint.grey} strokeWidth="2.6" strokeLinecap="round" />
      </g>
    </Restaurant>
  ),
  "w-dumplings": serves(smallDumplings),
  "w-pillow": serves(smallPillow),
  "w-soup": serves(tileParts.bowl("#e9a24a")),
  "w-sugar": serves(smallSugar),
  "w-listen": (
    <Restaurant>
      {waiter({ face: "smile", tilt: -10, right: [28, -84], left: [-18, -40], className: "sa-tilt" })}
      <Balloon x={206} y={50} w={38} h={28}><Mark size={22} fill={paint.jade}>?</Mark></Balloon>
    </Restaurant>
  ),
  "w-pause": (
    <Restaurant>
      {waiter({ face: "shock", blush: true, right: [46, -62], left: [-22, -40], className: "sa-freeze", children: tray(null, 18) })}
      <Balloon x={196} y={40} w={46} h={28}><Dots /></Balloon>
    </Restaurant>
  ),
  "w-what": (
    <Restaurant>
      {waiter({ face: "puzzled", tilt: -12, right: [30, -86], left: [-18, -40], className: "sa-tilt" })}
    </Restaurant>
  ),
} satisfies Record<string, ReactNode>;
