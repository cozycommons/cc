import type { ReactNode } from "react";
import { Balloon, Burst, Dots, Floor, ink, Mark, noFill, outline, paint, Person, Scribble, skins, thin, Tick, type Face, type PersonProps } from "./kit";
import { tileParts } from "./tiles";

const suit = "#55525e";
const man = (props: Omit<PersonProps, "top" | "hat" | "hair" | "moustache">) => (
  <Person top={suit} legs="#3a3840" hat="bowler" hair="bald" moustache tie={paint.red} {...props} />
);
const you = (props: Partial<PersonProps> & Pick<PersonProps, "x" | "y">) => <Person top={paint.jade} hair="short" {...props} />;

function Lift({ gap, children }: { gap: number; children?: ReactNode }) {
  const half = 58 - gap / 2;
  return (
    <g data-move={gap < 50 ? "close" : "open"}>
      <rect x="150" y="34" width="136" height="164" rx="6" fill={paint.steel} {...outline} />
      <rect x="160" y="46" width="116" height="150" fill={paint.night} />
      {children}
      <rect className="sa-door-l" x="160" y="46" width={half} height="150" fill="#eef1f3" {...thin} />
      <rect className="sa-door-r" x={276 - half} y="46" width={half} height="150" fill="#eef1f3" {...thin} />
      <rect x="150" y="34" width="136" height="12" fill={paint.steel} {...thin} />
      <rect x="204" y="14" width="28" height="16" rx="4" fill={paint.night} {...thin} />
      <path d="M212 26l6-8 6 8Z" fill={paint.mustard} />
      <rect x="294" y="104" width="12" height="26" rx="4" fill={paint.cream} {...thin} />
      <circle cx="300" cy="112" r="2.6" fill={paint.red} />
    </g>
  );
}

function Cafe({ children }: { children: ReactNode }) {
  return (
    <>
      <Floor y={186} colour="#e8cfa4" wall="#fdebd0" />
      <rect x="18" y="26" width="74" height="60" rx="5" fill={paint.sky} {...outline} />
      <path d="M55 26v60M18 56h74" stroke={ink} strokeWidth="2.4" />
      <path d="M256 0v34" stroke={ink} strokeWidth="3" strokeLinecap="round" />
      <path d="M236 34h40l14 26h-68Z" fill={paint.red} {...outline} />
      <path d="M246 60q10 10 20 0" fill={paint.mustard} {...thin} />
      {children}
    </>
  );
}

const cafeTable = (x: number, top?: ReactNode) => (
  <g transform={`translate(${x} 0)`}>
    <path d="M-58 166v36q58 16 116 0v-36Z" fill={paint.white} {...outline} />
    <path d="M-58 190q58 16 116 0" fill="none" stroke={paint.red} strokeWidth="4" opacity="0.75" />
    <ellipse cx="0" cy="166" rx="58" ry="12" fill={paint.cream} {...outline} />
    {top}
  </g>
);

const glass = (x: number, y: number, className?: string) => (
  <g transform={`translate(${x} ${y})`}>
    <g className={className}>
      <path d="M-10-26h20l-3 28h-14Z" fill={paint.white} {...thin} />
      <path d="M-8.600-14h17.200l-1.600 14h-14Z" fill={paint.water} />
      <path d="M-10-26h20l-3 28h-14Z" {...noFill} strokeWidth="2.2" />
    </g>
  </g>
);

function Train({ children }: { children: ReactNode }) {
  return (
    <>
      <rect width="320" height="240" fill="#e9eef0" />
      <rect y="38" width="320" height="64" fill={paint.sky} />
      <path d="M0 38h320M0 102h320M104 38v64M214 38v64" stroke={ink} strokeWidth="3" />
      <path d="M0 22h320" stroke={paint.grey} strokeWidth="5" strokeLinecap="round" />
      {[44, 96, 158, 220].map((x) => (
        <g key={x}>
          <path d={`M${x} 22v18`} stroke={ink} strokeWidth="2.6" />
          <path d={`M${x - 8} 40h16l-3 14h-10Z`} fill={paint.red} {...thin} />
        </g>
      ))}
      <rect y="206" width="320" height="34" fill="#c9d2d6" />
      <path d="M0 206h320" stroke={ink} strokeWidth="3" />
      <rect x="270" y="30" width="50" height="178" fill="#f6f8f9" {...outline} />
      <rect x="280" y="44" width="30" height="62" rx="5" fill={paint.sky} {...thin} />
      {children}
    </>
  );
}

const rider = (x: number, top: string, hair: PersonProps["hair"], face: Face, extra: Partial<PersonProps> = {}) => (
  <Person key={`${x}${top}`} x={x} y={212} top={top} hair={hair} face={face} {...extra} />
);

function Street({ children }: { children: ReactNode }) {
  return (
    <>
      <rect width="320" height="240" fill={paint.sky} />
      <path d="M0 150h46v-46h34v46h30V86h44v64h36v-38h40v38h34v-58h40v58h16" fill="#b9d7df" />
      <path d="M22 62c-14 0-16-17-3-19 2-16 26-19 32-5 9-8 25-1 23 11 12 0 13 13 1 13Z" fill={paint.white} opacity="0.9" />
      <rect y="150" width="320" height="90" fill="#cfc8bd" />
      <rect y="176" width="320" height="64" fill="#8f8a86" />
      <path d="M0 176h320" stroke={ink} strokeWidth="3" />
      <path d="M10 210h44M90 210h44M170 210h44M250 210h44" stroke={paint.cream} strokeWidth="5" strokeLinecap="round" />
      {children}
    </>
  );
}

const busStop = (x: number) => (
  <g>
    <path d={`M${x} 178V70`} stroke={ink} strokeWidth="5" strokeLinecap="round" />
    <rect x={x - 17} y="52" width="34" height="34" rx="8" fill={paint.red} {...outline} />
    <rect x={x - 9} y="62" width="18" height="10" rx="3" fill={paint.cream} />
    <circle cx={x - 5} cy="76" r="2.6" fill={paint.cream} />
    <circle cx={x + 5} cy="76" r="2.6" fill={paint.cream} />
  </g>
);

function Minibus({ x, face, className, door = false }: { x: number; face: Face; className?: string; door?: boolean }) {
  return (
    <g transform={`translate(${x} 0)`}>
      <g className={className}>
        <ellipse cx="74" cy="206" rx="78" ry="6" fill={paint.shade} />
        <path d="M0 196v-66c0-12 8-18 20-18h106c14 0 22 10 24 26l4 30v28Z" fill={paint.cream} {...outline} />
        <path d="M2 124c2-9 9-12 18-12h106c10 0 17 5 21 12Z" fill={paint.red} {...thin} />
        <path d="M0 172h154" stroke={paint.red} strokeWidth="7" />
        <rect x="12" y="130" width="36" height="28" rx="5" fill={paint.white} {...thin} />
        <rect x="56" y="130" width="36" height="28" rx="5" fill={paint.white} {...thin} />
        <path d="M100 130h36l8 28h-44Z" fill={paint.white} {...thin} />
        {door && <rect x="56" y="130" width="36" height="64" rx="4" fill={paint.night} {...thin} />}
        <g transform="translate(30 150) scale(0.62)">
          <circle r="19" fill={skins.light} {...outline} />
          <path d="M-15-13c0-22 30-22 30 0Z" fill="#2f2a2c" {...outline} />
          <path d="M-24-12h48" stroke={ink} strokeWidth="6.5" strokeLinecap="round" />
          <circle cx="-7" cy="-2" r={face === "shock" ? 3.4 : 2.4} fill={ink} />
          <circle cx="7" cy="-2" r={face === "shock" ? 3.4 : 2.4} fill={ink} />
          <path d="M-10 3c3-4 7-3 10 0 3-3 7-4 10 0-3 4-7 3-10 1-3 2-7 3-10-1Z" fill="#2f2420" />
          {face === "shout" && <path d="M-6 7h12q0 9-6 9t-6-9Z" fill={paint.redDark} {...thin} />}
          {face === "shock" && <ellipse cx="0" cy="11" rx="3" ry="4" fill={paint.redDark} {...thin} />}
        </g>
        <circle cx="120" cy="146" r="9" fill={skins.tan} {...thin} />
        <circle cx="34" cy="196" r="14" fill={ink} />
        <circle cx="118" cy="196" r="14" fill={ink} />
        <circle cx="34" cy="196" r="5.5" fill={paint.steel} />
        <circle cx="118" cy="196" r="5.5" fill={paint.steel} />
        <rect x="146" y="176" width="10" height="8" rx="3" fill={paint.mustard} {...thin} />
      </g>
    </g>
  );
}

const speed = (x: number, y: number) => (
  <path className="sa-streak" d={`M${x} ${y}h-46M${x - 8} ${y + 16}h-58M${x} ${y + 32}h-40`} stroke={paint.white} strokeWidth="5" strokeLinecap="round" />
);

const granny = (props: Partial<PersonProps> & Pick<PersonProps, "x" | "y">) => (
  <Person s={0.9} top="#d9799a" legs={paint.plum} hair="grey-bun" glasses skin={skins.light} {...props} />
);

const orange = (x: number, y: number, className?: string) => (
  <g transform={`translate(${x} ${y})`}>
    <g className={className}>
      <circle r="12" fill={paint.orange} {...thin} />
      <path d="M0-12c1-5 5-7 9-7-1 5-4 7-9 7Z" fill={paint.leaf} {...thin} />
    </g>
  </g>
);

function Market({ children }: { children: ReactNode }) {
  return (
    <>
      <Floor y={196} colour="#d9cdb8" wall="#fde9cf" />
      <path d="M0 40h150l-12 30H0Z" fill={paint.jade} {...outline} />
      <path d="M30 40l-6 30M70 40l-6 30M110 40l-6 30" stroke={paint.cream} strokeWidth="7" />
      <rect x="0" y="136" width="120" height="60" fill={paint.wood} {...outline} />
      {[18, 44, 70, 96].map((x) => <circle key={x} cx={x} cy="130" r="12" fill={paint.orange} {...thin} />)}
      {[31, 57, 83].map((x) => <circle key={x} cx={x} cy="114" r="12" fill={paint.orange} {...thin} />)}
      {children}
    </>
  );
}

function Stairs({ children }: { children: ReactNode }) {
  return (
    <>
      <rect width="320" height="240" fill="#fdebd0" />
      <rect x="214" y="22" width="80" height="64" rx="6" fill={paint.sky} {...outline} />
      <path d="M254 22v64M214 54h80" stroke={ink} strokeWidth="2.4" />
      <path d="M228 70c6-14 16-14 22 0M262 70c5-10 13-10 18 0" fill={paint.leaf} />
      <path d="M0 96h64v24h44v24h44v24h44v24h124v48H0Z" fill="#e3c9a0" {...outline} />
      <path d="M0 96h64M64 120h44M108 144h44M152 168h44" stroke={paint.cream} strokeWidth="3" opacity="0.7" />
      <path d="M0 188h196M0 212h220" stroke="#d3b78b" strokeWidth="3" strokeLinecap="round" />
      {children}
    </>
  );
}

/** A shopping bag with greens and a carrot sticking out, hanging from a hand at 0,0. */
const groceries = (
  <>
    <path d="M-7 6c-8-18-2-26 3-27 3 9 3 18 1 27ZM5 6c0-16 7-24 14-22-2 10-6 17-10 22Z" fill={paint.leaf} {...thin} />
    <path d="M-1 8l4-20" stroke={ink} strokeWidth="8" strokeLinecap="round" />
    <path d="M-1 8l4-20" stroke={paint.orange} strokeWidth="4.5" strokeLinecap="round" />
    <path d="M-15 6h30l-3 28h-24Z" fill={paint.red} {...outline} />
    <path d="M-13 14h26M-12 24h24" stroke={paint.cream} strokeWidth="3" />
    <path d="M-8 6q8-13 16 0" {...noFill} strokeWidth="2.4" />
  </>
);

type Neighbour = "suit" | "veg" | "kid" | "wet" | "toilet";
type Mood = "coming" | "yep" | "puzzled";

const toilet = (
  <g transform="translate(30 -112) scale(1.15)">
    <rect x="-26" y="-34" width="20" height="34" rx="4" fill={paint.white} {...outline} />
    <path d="M-10-8h38c2 14-6 24-18 26l2 12h-22l2-14c-4-4-6-12-2-24Z" fill={paint.white} {...outline} />
    <path d="M-12-10h42" stroke={ink} strokeWidth="6" strokeLinecap="round" />
    <path d="M-12-10h42" stroke={paint.sky} strokeWidth="2.6" strokeLinecap="round" />
    <path d="M-20-26h8" stroke={paint.steel} strokeWidth="3" strokeLinecap="round" />
  </g>
);

function neighbour(who: Neighbour, mood: Mood) {
  const [x, y] = mood === "coming" ? [86, 120] : [174, 168];
  const face: Face = mood === "puzzled" ? "puzzled" : mood === "yep" ? "beam" : "smile";
  const className = mood === "coming" ? "sa-step" : mood === "yep" ? "sa-nod" : "sa-tilt";
  const shared = { x, y, className, tilt: mood === "puzzled" ? 10 : 0 };
  switch (who) {
    case "suit":
      return (
        <Person {...shared} top={paint.navy} hair="side" glasses tie={paint.red} face={face} right={[28, -26]}>
          <rect x="16" y="-22" width="30" height="22" rx="4" fill={paint.woodDark} {...outline} />
          <path d="M24-22v-5h14v5" {...noFill} />
        </Person>
      );
    case "veg":
      return (
        <Person {...shared} top={paint.pink} hair="bun" face={face} left={[-28, -26]} right={[28, -26]}>
          {[-28, 28].map((bx) => (
            <g key={bx} transform={`translate(${bx} -22)`}>
              {groceries}
            </g>
          ))}
        </Person>
      );
    case "kid":
      return (
        <Person
          {...shared} s={0.86} top={paint.cream} legs={paint.navy} hair="kid" face={face} blush
          behind={<rect x="-24" y="-66" width="48" height="46" rx="12" fill={paint.red} {...outline} />}
        >
          <path d="M-13-60v30M13-60v30" stroke={paint.redDark} strokeWidth="5" strokeLinecap="round" />
        </Person>
      );
    case "wet":
      return (
        <Person {...shared} top="#8e9aa3" hair="bob" face={mood === "coming" ? "worry" : face}>
          <path d="M-28-98l-4 12M-10-116l-4 12M14-116l-4 12M32-98l-4 12M-36-66l-4 12M40-66l-4 12" stroke={paint.water} strokeWidth="4.5" strokeLinecap="round" className="sa-drip" />
          <ellipse cx="0" cy="3" rx="36" ry="6" fill={paint.water} opacity="0.7" />
        </Person>
      );
    case "toilet":
      return (
        <Person {...shared} top={paint.mustard} hair="short" face={mood === "puzzled" ? "puzzled" : "flat"} right={[36, -96]} left={[-22, -24]}>
          {toilet}
        </Person>
      );
  }
}

const stairsScene = (who: Neighbour, mood: Mood) => (
  <Stairs>
    {neighbour(who, mood)}
    {mood === "puzzled" && <g transform="translate(206 62)"><Mark size={34} fill={paint.red}>?</Mark></g>}
    {mood === "yep" && <Burst x={174} y={62} r={10} colour={paint.jade} />}
    {you({ x: 276, y: 214, s: 0.92, face: mood === "coming" ? "talk" : mood === "yep" ? "beam" : "worry", left: mood === "coming" ? [-30, -84] : [-24, -22], className: mood === "coming" ? "sa-bob" : undefined })}
  </Stairs>
);

const neighbours: Neighbour[] = ["suit", "veg", "kid", "wet", "toilet"];
const stairs = Object.fromEntries(
  neighbours.flatMap((who) => [
    [`n-${who}`, stairsScene(who, "coming")],
    [`n-${who}-yep`, stairsScene(who, "yep")],
    [`n-${who}-puzzled`, stairsScene(who, "puzzled")],
  ]),
) as Record<`n-${Neighbour}` | `n-${Neighbour}-yep` | `n-${Neighbour}-puzzled`, ReactNode>;

const auntie = (props: Partial<PersonProps> & Pick<PersonProps, "x" | "y">) => <Person top={paint.plum} hair="bun" {...props} />;

const sofa = (
  <g transform="translate(0 -138)">
    <path d="M-48-6c0-20 8-28 20-28h56c12 0 20 8 20 28v20h-96Z" fill={paint.red} {...outline} />
    <path d="M-56 2c0-10 16-10 16 0v16h80V2c0-10 16-10 16 0v30H-56Z" fill="#e2685a" {...outline} />
    <path d="M0-30v30" stroke={paint.redDark} strokeWidth="2.6" />
  </g>
);

export const streetScenes = {
  "m-lift-closing": (
    <>
      <Floor />
      <Lift gap={18} />
      {man({ x: 78, y: 206, face: "shout", left: [-30, -40], right: [40, -64], className: "sa-run" })}
      <Burst x={132} y={126} r={11} colour={paint.red} />
    </>
  ),
  "m-lift-open": (
    <>
      <Floor />
      <Lift gap={104}>
        <Person x={188} y={196} s={0.82} top={paint.mustard} hair="bob" face="smile" right={[40, -58]} />
        {man({ x: 246, y: 198, s: 0.86, face: "beam", right: [16, -106] })}
      </Lift>
      <Burst x={246} y={84} r={9} colour={paint.jade} />
    </>
  ),
  "m-lift-shut": (
    <>
      <Floor />
      <Lift gap={0} />
      {man({ x: 96, y: 206, face: "worry", left: [-24, -24], right: [30, -40], tilt: -6 })}
    </>
  ),
  "m-cafe-call": (
    <Cafe>
      <Person x={262} y={184} s={0.66} top={paint.white} hair="side" tie={ink} apron={paint.night} face="flat" right={[30, -72]}>
        <ellipse cx="32" cy="-78" rx="20" ry="4.5" fill={paint.steel} {...thin} />
      </Person>
      {man({ x: 104, y: 214, face: "talk", right: [36, -120], className: "sa-reach" })}
      {cafeTable(104)}
    </Cafe>
  ),
  "m-cafe-coming": (
    <Cafe>
      {man({ x: 104, y: 214, face: "smile", right: [30, -60] })}
      {cafeTable(104)}
      <Person x={222} y={214} top={paint.white} hair="side" tie={ink} apron={paint.night} face="smile" left={[-36, -74]} className="sa-in-right">
        <ellipse cx="-38" cy="-80" rx="22" ry="5" fill={paint.steel} {...thin} />
      </Person>
    </Cafe>
  ),
  "m-water": (
    <Cafe>
      {man({ x: 104, y: 214, face: "beam", right: [18, -108] })}
      {cafeTable(104, glass(26, 162, "sa-drop"))}
      <path d="M330 132q-80-14-166 14" fill="none" stroke={ink} strokeWidth="15" strokeLinecap="round" />
      <path d="M330 132q-80-14-166 14" fill="none" stroke={paint.white} strokeWidth="10" strokeLinecap="round" />
      <circle cx="162" cy="146" r="7" fill={skins.tan} {...thin} />
    </Cafe>
  ),
  "m-train-stuck": (
    <Train>
      {rider(40, paint.navy, "short", "flat", { right: [18, -150] })}
      {rider(202, paint.mustard, "bob", "sleepy", { left: [-18, -150] })}
      {man({ x: 122, y: 212, face: "worry", left: [-18, -40], right: [18, -40], className: "sa-squeeze" })}
      {rider(84, paint.plum, "bun", "flat")}
      {rider(160, paint.jade, "side", "flat", { glasses: true })}
      {rider(236, paint.pink, "kid", "flat", { s: 0.9 })}
    </Train>
  ),
  "m-train-through": (
    <Train>
      {rider(30, paint.navy, "short", "smile", { right: [18, -150] })}
      {rider(74, paint.plum, "bun", "smile", { tilt: -8 })}
      {rider(124, paint.jade, "side", "smile", { glasses: true, tilt: -8 })}
      {rider(172, paint.mustard, "bob", "smile", { tilt: -6 })}
      {man({ x: 256, y: 212, face: "beam", right: [16, -106], className: "sa-in-left" })}
      <path d="M196 132h26m-10-10l10 10-10 10" fill="none" stroke={paint.jade} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </Train>
  ),
  "m-bus-coming": (
    <Street>
      {busStop(268)}
      <Minibus x={20} face="shout" className="sa-drive" />
      <Burst x={62} y={116} r={11} colour={paint.red} />
    </Street>
  ),
  "m-bus-stops": (
    <Street>
      {busStop(268)}
      <Minibus x={56} face="smile" door />
      {man({ x: 244, y: 214, s: 0.86, face: "beam", right: [16, -106], className: "sa-hop" })}
    </Street>
  ),
  "m-bus-past": (
    <Street>
      {busStop(92)}
      {speed(150, 136)}
      <Minibus x={170} face="shock" className="sa-zoom" />
    </Street>
  ),
  "m-orange": (
    <Market>
      {granny({ x: 150, y: 212, face: "smile", right: [38, -58] })}
      {man({ x: 250, y: 214, face: "beam", left: [-36, -52], right: [22, -30] })}
      {orange(196, 150, "sa-pop")}
    </Market>
  ),
  "m-orange-laugh": (
    <Market>
      {granny({ x: 150, y: 212, face: "laugh", right: [34, -84], className: "sa-nod" })}
      {man({ x: 250, y: 214, face: "puzzled", left: [-26, -54], right: [22, -30], tilt: 8 })}
      {orange(222, 156)}
      <path d="M186 96l10-8M192 112h12" stroke={paint.red} strokeWidth="4.5" strokeLinecap="round" />
    </Market>
  ),
  "m-hat": (
    <>
      <Floor colour="#e8cfa4" wall="#fdebd0" />
      {you({ x: 160, y: 212, s: 1.25, face: "beam" })}
      <g transform="translate(160 62) scale(1.25)">
        <g className="sa-drop">
          <path d="M-15-13c0-22 30-22 30 0Z" fill="#2f2a2c" {...outline} />
          <path d="M-24-12h48" stroke={ink} strokeWidth="6.5" strokeLinecap="round" />
          <path d="M-14-16h28" stroke={paint.red} strokeWidth="3.4" />
        </g>
      </g>
      <Burst x={160} y={26} r={11} colour={paint.mustard} />
    </>
  ),
  "m-bow": (
    <>
      <Floor colour="#e8cfa4" wall="#fdebd0" />
      {man({ x: 160, y: 214, s: 1.3, face: "beam", right: [18, -106], className: "sa-nod" })}
    </>
  ),

  "n-two": (
    <Stairs>
      {auntie({ x: 174, y: 168, face: "talk", right: [36, -70] })}
      <Balloon x={196} y={34} w={42} h={28}><Dots /></Balloon>
      <Person x={268} y={214} s={0.94} top={paint.pink} hair="bob" face="smile" left={[-28, -26]} right={[28, -26]}>
        {[-28, 28].map((bx) => (
          <g key={bx} transform={`translate(${bx} -22)`}>
            {groceries}
          </g>
        ))}
      </Person>
    </Stairs>
  ),
  "n-two-yep": (
    <Stairs>
      {auntie({ x: 174, y: 168, face: "beam", className: "sa-nod" })}
      <Person x={268} y={214} s={0.94} top={paint.pink} hair="bob" face="beam" left={[-28, -26]} right={[28, -26]} className="sa-nod">
        {[-28, 28].map((bx) => (
          <g key={bx} transform={`translate(${bx} -22)`}>
            {groceries}
          </g>
        ))}
      </Person>
      <Balloon x={232} y={76} w={34} h={24} flip><Tick size={18} colour={paint.jade} /></Balloon>
    </Stairs>
  ),
  "n-you": (
    <Stairs>
      {you({ x: 236, y: 214, s: 1.15, face: "smile", right: [26, -92], tilt: 8, className: "sa-tilt" })}
      <path className="sa-sound" d="M286 96q12 16 0 32M300 84q20 28 0 56" fill="none" stroke={paint.jade} strokeWidth="5" strokeLinecap="round" />
    </Stairs>
  ),
  ...stairs,
  "n-sofa": (
    <Stairs>
      {auntie({ x: 96, y: 144, face: "talk", right: [36, -70] })}
      <Balloon x={118} y={10} w={42} h={28}><Dots /></Balloon>
      {you({ x: 248, y: 214, face: "worry", left: [-42, -112], right: [42, -112], children: sofa })}
    </Stairs>
  ),
  "n-sofa-yep": (
    <Stairs>
      {auntie({ x: 96, y: 144, face: "beam", className: "sa-nod" })}
      {you({ x: 248, y: 214, face: "smile", left: [-42, -112], right: [42, -112], children: sofa, className: "sa-nod" })}
      <Burst x={96} y={38} r={10} colour={paint.jade} />
    </Stairs>
  ),
  "n-sofa-explain": (
    <Stairs>
      {auntie({ x: 96, y: 144, face: "sleepy", tilt: 14 })}
      {you({ x: 248, y: 214, face: "talk", left: [-42, -112], right: [42, -112], children: sofa })}
      <g transform="translate(96 4) scale(0.86)">
        <path d="M8 0h92a10 10 0 0 1 10 10v48a10 10 0 0 1-10 10H96l12 16-26-16H8A10 10 0 0 1-2 58V10A10 10 0 0 1 8 0Z" fill={paint.white} {...outline} />
        <g transform="translate(30 22)"><Scribble /></g>
        <g transform="translate(76 22)"><Scribble /></g>
        <g transform="translate(30 46)"><Scribble /></g>
        <g transform="translate(76 46)"><Scribble /></g>
      </g>
    </Stairs>
  ),
  "n-cooking": (
    <>
      <Floor y={186} colour="#e8cfa4" wall="#fdebd0" />
      <rect x="150" y="150" width="170" height="60" fill={paint.steel} {...outline} />
      <g transform="translate(176 62) scale(1.05)">{tileParts.bowl("#e9a24a")}</g>
      <Person x={96} y={214} top={paint.mustard} hair="bob" apron={paint.cream} face="smile" right={[56, -70]} className="sa-stir">
        <path d="M56-70l26 22" stroke={ink} strokeWidth="5" strokeLinecap="round" />
      </Person>
    </>
  ),
} satisfies Record<string, ReactNode>;
