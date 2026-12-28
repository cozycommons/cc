import type { ReactNode } from "react";

const ink = "#4a2f22";
const cream = "#fff6e6";
const red = "#d95c48";
const yellow = "#f7c45f";
const green = "#5cb974";
const blue = "#9bd0d9";
const teal = "#4f9b86";
const orange = "#eda552";
const skin = "#f6d2ae";
const brown = "#8a5a3c";
const line = { stroke: ink, strokeWidth: 2.4, strokeLinecap: "round", strokeLinejoin: "round" } as const;

type Hair = "short" | "long" | "bun" | "tuft";
type Mood = "smile" | "flat" | "open" | "sad" | "wavy" | "asleep";
type Point = readonly [number, number];

interface PersonProps {
  x: number;
  y?: number;
  size?: number;
  shirt: string;
  hair?: Hair;
  hairColor?: string;
  mood?: Mood;
  /** Where the hands are, from the feet, before scaling. */
  left?: Point;
  right?: Point;
  legs?: boolean;
  children?: ReactNode;
}

const moods: Record<Mood, ReactNode> = {
  smile: <path d="M-5-49q5 5 10 0" fill="none" {...line} strokeWidth={2} />,
  flat: <path d="M-4-47.5h8" fill="none" {...line} strokeWidth={2} />,
  open: <path d="M-5.5-49.5H5.5Q5-41.5 0-41.5T-5.5-49.5Z" fill="#a8443a" stroke={ink} strokeWidth={1.8} strokeLinejoin="round" />,
  sad: <path d="M-4-45.5q4-4 8 0" fill="none" {...line} strokeWidth={2} />,
  wavy: <path d="M-6-47q3-3 6 0t6 0" fill="none" {...line} strokeWidth={2} />,
  asleep: <path d="M-3-47h5" fill="none" {...line} strokeWidth={2} />,
};

const hairs: Record<Hair, (color: string) => ReactNode> = {
  short: (color) => <path d="M-13-55C-14-70 14-70 13-55 8-62-2-63-13-55Z" fill={color} {...line} />,
  long: (color) => <path d="M-13-40C-18-72 18-72 13-40L10-42C12-60 4-62-2-61-10-60-12-52-10-42Z" fill={color} {...line} />,
  bun: (color) => (
    <>
      <circle cy={-70} r={6} fill={color} {...line} />
      <path d="M-13-54C-14-70 14-70 13-54 8-62-8-62-13-54Z" fill={color} {...line} />
    </>
  ),
  tuft: (color) => <path d="M-12-57C-10-68 10-68 12-57 6-61 2-60 0-64-3-60-7-61-12-57Z" fill={color} {...line} />,
};

function Person({ x, y = 94, size = 1, shirt, hair = "short", hairColor = "#5e4942", mood = "smile", left = [-15, -18], right = [15, -18], legs = true, children }: PersonProps) {
  return (
    <g transform={`translate(${x} ${y}) scale(${size})`}>
      {legs && <path d="M-5-14V-1M5-14V-1" {...line} strokeWidth={6} stroke={brown} />}
      <path d="M-10-34Q0-42 10-34L12-12H-12Z" fill={shirt} {...line} />
      <path d={`M-9-32L${left[0]} ${left[1]}M9-32L${right[0]} ${right[1]}`} fill="none" stroke={ink} strokeWidth={8.4} strokeLinecap="round" />
      <path d={`M-9-32L${left[0]} ${left[1]}M9-32L${right[0]} ${right[1]}`} fill="none" stroke={shirt} strokeWidth={4.6} strokeLinecap="round" />
      <circle cx={left[0]} cy={left[1]} r={3.4} fill={skin} stroke={ink} strokeWidth={2} />
      <circle cx={right[0]} cy={right[1]} r={3.4} fill={skin} stroke={ink} strokeWidth={2} />
      <circle cy={-52} r={12.5} fill={skin} {...line} />
      {mood === "asleep" ? <path d="M-8-53q3 2 5 0M3-53q3 2 5 0" fill="none" {...line} strokeWidth={2} /> : <path d="M-4.5-53v.1M4.5-53v.1" {...line} strokeWidth={3.4} />}
      {moods[mood]}
      {hairs[hair](hairColor)}
      {children}
    </g>
  );
}

const grandma = { hair: "bun", hairColor: "#d9d2c8", shirt: "#b88bb5" } as const;
const kid = { hair: "tuft", shirt: yellow } as const;
/** The person who is talking wears red in every money picture. */
const speaker = { hair: "short", shirt: red } as const;
const friend = { hair: "long", shirt: "#6fa8c9" } as const;

const Ground = ({ rx = 44 }: { rx?: number }) => <ellipse cx={60} cy={95} rx={rx} ry={5} fill="rgb(74 47 34 / 0.12)" />;
const At = ({ x, y, s = 1, children }: { x: number; y: number; s?: number; children: ReactNode }) => <g transform={`translate(${x} ${y}) scale(${s})`}>{children}</g>;

const Glass = ({ fill = blue }: { fill?: string }) => (
  <>
    <path d="M-7-10H7L5 10H-5Z" fill="#fffdf8" {...line} />
    <path d="M-6-3H6L4.6 8.6H-4.6Z" fill={fill} />
  </>
);
const Steam = () => <path d="M-6-3q-4-5 0-9t0-8M5-3q-4-5 0-9t0-8" fill="none" stroke="#c8b498" strokeWidth={2.6} strokeLinecap="round" />;
const Bowl = ({ fill, steam = false }: { fill: string; steam?: boolean }) => (
  <>
    {steam && <At x={0} y={-6}><Steam /></At>}
    <ellipse rx={18} ry={5} fill={fill} {...line} />
    <path d="M-18 0C-17 13-8 17 0 17S17 13 18 0Q0 9-18 0Z" fill={cream} {...line} />
  </>
);
const Rice = () => (
  <>
    <path d="M-15 0C-12-17 12-17 15 0Z" fill="#fffdf8" {...line} />
    <path d="M-18 0C-17 13-8 17 0 17S17 13 18 0Z" fill={teal} {...line} />
  </>
);
const Money = () => (
  <>
    <rect x={-10} y={-6} width={20} height={12} rx={2} fill="#8ecf9c" {...line} />
    <circle r={3} fill="none" stroke={ink} strokeWidth={1.8} />
  </>
);
const Wallet = () => (
  <>
    <rect x={-10} y={-7} width={20} height={14} rx={3} fill={brown} {...line} />
    <path d="M3-2h7v5H3Z" fill={yellow} stroke={ink} strokeWidth={1.8} />
  </>
);
const Table = ({ y = 72 }: { y?: number }) => (
  <>
    <path d={`M24 ${y + 4}V94M96 ${y + 4}V94`} {...line} strokeWidth={5} stroke={brown} />
    <rect x={12} y={y} width={96} height={7} rx={3} fill="#d99a5f" {...line} />
  </>
);
const SchoolBag = () => (
  <>
    <path d="M-5-10q5-6 10 0" fill="none" {...line} />
    <rect x={-10} y={-10} width={20} height={21} rx={5} fill={teal} {...line} />
    <rect x={-6} y={0} width={12} height={7} rx={2} fill={blue} stroke={ink} strokeWidth={1.8} />
  </>
);
const School = () => (
  <>
    <path d="M0-34v-10h12l-3 4 3 4H0" fill={red} stroke={ink} strokeWidth={2} strokeLinejoin="round" />
    <path d="M-10-16 0-32 10-16Z" fill={red} {...line} />
    <rect x={-28} y={-16} width={56} height={34} fill={cream} {...line} />
    <rect x={-5} y={2} width={10} height={16} fill={brown} {...line} />
    <path d="M-20-8h7v7h-7ZM13-8h7v7h-7Z" fill={blue} stroke={ink} strokeWidth={2} />
  </>
);
const House = () => (
  <>
    <path d="M-24-2 0-24 24-2Z" fill={orange} {...line} />
    <rect x={-18} y={-2} width={36} height={24} fill={cream} {...line} />
    <rect x={-5} y={7} width={10} height={15} fill={teal} {...line} />
  </>
);
const Snow = ({ x, y }: { x: number; y: number }) => <path d={`M${x - 4} ${y}h8M${x} ${y - 4}v8M${x - 3} ${y - 3}l6 6M${x + 3} ${y - 3}l-6 6`} stroke="#6fa8c9" strokeWidth={1.8} strokeLinecap="round" />;
const Heart = () => <path d="M0 6C-12-3-6-11 0-5 6-11 12-3 0 6Z" fill={red} stroke={ink} strokeWidth={2} strokeLinejoin="round" />;
const Says = ({ children, x, y, w = 40, h = 26, tail = 1 }: { children?: ReactNode; x: number; y: number; w?: number; h?: number; tail?: 1 | -1 }) => (
  <g transform={`translate(${x} ${y})`}>
    <path d={`M${-tail * 6} ${h / 2 - 3}L${-tail * 12} ${h / 2 + 10}L${tail * 5} ${h / 2 - 3}`} fill="#fffdf8" {...line} />
    <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={9} fill="#fffdf8" {...line} />
    <path d={`M${-tail * 5} ${h / 2 - 1.5}H${tail * 4}`} stroke="#fffdf8" strokeWidth={4} />
    {children}
  </g>
);
const Waves = ({ flip = false }: { flip?: boolean }) => (
  <path transform={flip ? "scale(-1 1)" : undefined} d="M0-6q4 6 0 12M6-10q7 10 0 20" fill="none" stroke={red} strokeWidth={2.8} strokeLinecap="round" />
);
const Arrow = () => <path d="M-10 0H8M2-6l7 6-7 6" fill="none" {...line} strokeWidth={3.4} />;
const Jacket = ({ fill = red }: { fill?: string }) => (
  <>
    <path d="M-14-14-6-18H6l8 4 8 18-7 4-4-9V18H-11V-1l-4 9-7-4Z" fill={fill} {...line} />
    <path d="M0-16V18" {...line} strokeWidth={2} />
  </>
);
const Check = () => <path d="M-8 0-2 7 9-7" fill="none" stroke={green} strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" />;
const Cross = () => <path d="M-7-7 7 7M7-7-7 7" fill="none" stroke={red} strokeWidth={5} strokeLinecap="round" />;
const Clock = ({ late = false }: { late?: boolean }) => (
  <>
    <circle r={12} fill="#fffdf8" {...line} />
    <path d={late ? "M0-7V0L-6 5" : "M0-7V0H6"} fill="none" {...line} />
  </>
);
const CalendarPage = ({ children }: { children?: ReactNode }) => (
  <>
    <rect x={-17} y={-15} width={34} height={32} rx={4} fill="#fffdf8" {...line} />
    <path d="M-17-6v-5a4 4 0 0 1 4-4h26a4 4 0 0 1 4 4v5Z" fill={red} {...line} />
    <At x={0} y={6} s={0.85}>{children}</At>
  </>
);
const Cake = () => (
  <>
    <path d="M-15 0V12H15V0Z" fill="#f5d9a8" {...line} />
    <path d="M-15 0C-15-9 15-9 15 0 11 5 8 0 5 3S-1 5-4 2-12 5-15 0Z" fill="#f4a7a0" {...line} />
    <circle cy={-9} r={4} fill={red} {...line} />
  </>
);
const Bus = () => (
  <>
    <rect x={-22} y={-15} width={44} height={26} rx={5} fill={red} {...line} />
    <path d="M-17-10h9v9h-9ZM-4-10H5v9H-4ZM9-10h9v9H9Z" fill={blue} stroke={ink} strokeWidth={1.8} />
    <circle cx={-12} cy={12} r={4.5} fill={ink} />
    <circle cx={12} cy={12} r={4.5} fill={ink} />
  </>
);
const Pan = () => (
  <>
    <path d="M14 0H32" {...line} strokeWidth={5} />
    <path d="M-15-3H15L11 7H-11Z" fill="#7d8790" {...line} />
    <path d="M-10-5q5-6 10-1t9-1" fill="none" stroke={orange} strokeWidth={4} strokeLinecap="round" />
  </>
);

const face = (mood: ReactNode, fill: string) => (
  <>
    <circle cx={60} cy={50} r={36} fill={fill} {...line} strokeWidth={3.4} />
    {mood}
  </>
);

const drawings = {
  "drink-water": (
    <>
      <Ground rx={26} />
      <Person x={56} size={1.25} {...kid} mood="flat" right={[7, -42]} left={[-14, -20]} />
      <At x={72} y={39} s={1.1}><Glass /></At>
    </>
  ),
  rice: <><Ground /><At x={60} y={58} s={2}><Rice /></At></>,
  shoes: (
    <>
      <Ground />
      {[0, 24].map((dx) => (
        <g key={dx} transform={`translate(${dx - 4} ${dx / 2})`}>
          <path d="M20 48c5 5 11 5 16 0l3 8c9 7 18 8 26 11 5 2 5 11-1 11H22c-6-6-6-20-2-30Z" fill={red} {...line} />
          <path d="M19 71h48" stroke="#fffdf8" strokeWidth={4} strokeLinecap="round" />
          <path d="m42 58 5-5M49 62l5-5" stroke="#fffdf8" strokeWidth={3} strokeLinecap="round" />
        </g>
      ))}
    </>
  ),
  bed: (
    <>
      <Ground />
      <path d="M16 36V90M104 56V90" {...line} strokeWidth={6} stroke={brown} />
      <rect x={16} y={60} width={88} height={20} rx={4} fill={cream} {...line} />
      <rect x={20} y={48} width={28} height={14} rx={6} fill="#fffdf8" {...line} />
      <path d="M46 80V60q30-10 58 0V80Z" fill={blue} {...line} />
    </>
  ),
  "jacket-on": (
    <>
      <Snow x={16} y={20} /><Snow x={102} y={32} /><Snow x={24} y={52} />
      <Ground rx={26} />
      <Person x={60} size={1.25} hair="tuft" shirt={teal} left={[-22, -36]} right={[14, -16]}>
        <path d="M-11-34-3-38V-10H-13ZM11-34 3-38V-10H13Z" fill={red} {...line} />
        <path d="M-9-32-22-36" stroke={red} strokeWidth={5} strokeLinecap="round" />
      </Person>
      <path d="M86 78V58M79 65l7-8 7 8" fill="none" {...line} strokeWidth={3.6} stroke={green} />
    </>
  ),
  "jacket-off": (
    <>
      <Ground />
      <Person x={42} size={1.25} hair="tuft" shirt={yellow} right={[24, -30]} />
      <At x={86} y={64} s={0.95}><Jacket /></At>
      <path d="M86 20V36M79 29l7 8 7-8" fill="none" {...line} strokeWidth={3.6} stroke={orange} />
    </>
  ),
  "iced-drink": (
    <>
      <Ground />
      <Person x={42} size={1.25} {...kid} right={[20, -30]} />
      <At x={82} y={56} s={1.7}>
        <path d="M2-10 6-21" stroke={red} strokeWidth={3} strokeLinecap="round" />
        <Glass fill={orange} />
        <path d="M-4-4h5v5h-5ZM0 2h4v4H0Z" fill="#fffdf8" stroke={ink} strokeWidth={1} />
      </At>
    </>
  ),
  umbrella: (
    <>
      <Ground rx={28} />
      <Person x={52} size={1.05} {...kid} right={[16, -34]} />
      <path d="M69 60V22" {...line} strokeWidth={3.4} />
      <path d="M28 30C32 2 106 2 110 30 100 24 92 24 86 30 78 24 62 24 54 30 46 24 38 24 28 30Z" fill={red} {...line} />
    </>
  ),
  "at-grandmas": (
    <>
      <Person x={32} y={92} size={0.95} {...grandma} right={[17, -24]} legs={false} />
      <Person x={84} y={92} size={0.88} {...kid} mood="open" left={[-16, -26]} legs={false} />
      <Table y={74} />
      <At x={58} y={64} s={0.62}><Rice /></At>
      <At x={38} y={66} s={0.4}><Bowl fill={orange} /></At>
      <At x={99} y={24} s={0.8}><House /></At>
      <At x={99} y={35} s={0.7}><SchoolBag /></At>
    </>
  ),
  "school-then-grandma": (
    <>
      <At x={30} y={58} s={0.88}><School /></At>
      <At x={62} y={62} s={0.8}><Arrow /></At>
      <Person x={92} y={90} size={0.92} {...grandma} left={[-14, -22]} />
      <At x={76} y={70} s={0.5}><Rice /></At>
    </>
  ),
  "home-in-bed": (
    <>
      <path d="M14 34V90M106 56V90" {...line} strokeWidth={6} stroke={brown} />
      <rect x={14} y={62} width={92} height={18} rx={4} fill={cream} {...line} />
      <circle cx={36} cy={52} r={12.5} fill={skin} {...line} />
      <path d="M24 50C24 36 46 34 48 48 40 42 30 43 24 50Z" fill="#5e4942" {...line} />
      <path d="M30 53q3 2 5 0M39 53q3 2 5 0M35 59h4" fill="none" {...line} strokeWidth={2} />
      <path d="M48 80V58q30-10 58 0V80Z" fill={blue} {...line} />
      <path d="M62 34h9l-9 11h9M80 18h12L80 32h12" fill="none" {...line} strokeWidth={3} />
    </>
  ),
  "grandma-at-school": (
    <>
      <At x={76} y={62} s={1.35}><School /></At>
      <Person x={22} size={0.98} {...grandma} right={[18, -40]} />
      <Ground />
    </>
  ),
  caller: (
    <>
      <Person x={60} y={98} size={1.35} {...speaker} mood="open" legs={false} right={[15, -47]} />
      <rect x={76} y={22} width={9} height={19} rx={2.5} fill={ink} transform="rotate(12 80 31)" />
      <At x={96} y={34}><Waves /></At>
    </>
  ),
  "friend-lends": (
    <>
      <Ground />
      <Person x={28} {...speaker} mood="smile" right={[17, -26]} />
      <Person x={92} {...friend} left={[-18, -28]} />
      <At x={66} y={64}><Money /></At>
      <g transform="translate(60 44) scale(-1 1)"><Arrow /></g>
    </>
  ),
  "speaker-lends": (
    <>
      <Ground />
      <Person x={28} {...speaker} right={[18, -28]} />
      <Person x={92} {...friend} left={[-17, -26]} />
      <At x={54} y={64}><Money /></At>
      <At x={60} y={44}><Arrow /></At>
    </>
  ),
  "finds-wallet": (
    <>
      <path d="M4 94H116" {...line} />
      <path d="M100 94V34" {...line} strokeWidth={4} />
      <circle cx={100} cy={28} r={8} fill={yellow} {...line} />
      <Person x={38} {...speaker} mood="open" right={[20, -10]} />
      <At x={72} y={86}><Wallet /></At>
      <path d="M72 70v-8M60 73l-5-6M84 73l5-6" {...line} stroke={orange} />
    </>
  ),
  "buys-wallet": (
    <>
      <Person x={30} {...speaker} right={[18, -28]} />
      <path d="M58 26H112" {...line} strokeWidth={4} />
      <path d="M58 26q7 14 13.5 0 7 14 13.5 0 7 14 13.5 0 7 14 13.5 0Z" fill={yellow} {...line} />
      <rect x={60} y={64} width={50} height={30} fill="#d99a5f" {...line} />
      <At x={86} y={54}><Wallet /></At>
      <At x={54} y={64} s={0.8}><Money /></At>
    </>
  ),
  "two-friends": (
    <>
      <Person x={30} y={100} size={1.1} {...friend} mood="open" legs={false} />
      <Person x={90} y={100} size={1.1} {...speaker} mood="wavy" legs={false} />
      <Says x={48} y={16} w={30} h={20}><At x={0} y={-2} s={0.42}><Bowl fill={orange} /></At></Says>
    </>
  ),
  "being-kind": (
    <>
      <Person x={46} y={92} size={1.2} {...speaker} mood="wavy" legs={false} right={[22, -44]} left={[-14, -20]} />
      <path d="M66 24q5 7 0 10-5-3 0-10Z" fill={blue} stroke={ink} strokeWidth={1.8} />
      <Table y={76} />
      <At x={88} y={64} s={0.7}><Bowl fill={orange} /></At>
    </>
  ),
  "loved-it": (
    <>
      <Person x={46} y={92} size={1.2} {...speaker} mood="open" legs={false} right={[22, -30]} />
      <Table y={76} />
      <ellipse cx={88} cy={74} rx={15} ry={4} fill="#fffdf8" {...line} />
      <At x={82} y={26} s={1.5}><Heart /></At>
      <At x={102} y={46}><Heart /></At>
    </>
  ),
  "not-tried": (
    <>
      <Person x={40} y={92} size={1.2} {...speaker} mood="flat" legs={false} />
      <Table y={76} />
      <path d="M68 75C68 50 108 50 108 75Z" fill="#c9d2d6" {...line} />
      <circle cx={88} cy={54} r={3.4} fill={ink} />
      <path d="M80 26c0-10 16-10 16 0 0 7-8 6-8 12M88 45v.1" fill="none" {...line} strokeWidth={4} />
    </>
  ),
  "cooked-it": (
    <>
      <Person x={42} y={98} size={1.15} {...speaker} right={[24, -26]}>
        <path d="M-10-62C-20-76-4-82 0-76 4-82 20-76 10-62Z" fill="#fffdf8" {...line} />
        <path d="M-6-32H6V-12H-6Z" fill="#fffdf8" {...line} />
      </Person>
      <At x={86} y={64}><Pan /></At>
      <path d="M78 84q8-14 16 0" fill={orange} {...line} />
    </>
  ),
  "grandma-tea": (
    <>
      <Ground />
      <Person x={40} size={1.2} {...grandma} right={[26, -32]} />
      <At x={84} y={52} s={0.95}>
        <Steam />
        <path d="M-13 0H13C13 12 8 16 0 16S-13 12-13 0Z" fill={teal} {...line} />
      </At>
    </>
  ),
  "more-food": (
    <>
      <Person x={32} y={92} size={1.15} {...grandma} right={[22, -36]} legs={false} />
      <Table y={78} />
      <At x={68} y={46} s={0.75}><Rice /></At>
      <ellipse cx={92} cy={76} rx={17} ry={4} fill="#fffdf8" {...line} />
      <ellipse cx={90} cy={70} rx={12} ry={4} fill="#fffdf8" {...line} />
      <path d="M84 40h10M89 35v10" {...line} strokeWidth={4} stroke={green} />
    </>
  ),
  "cake-shop": (
    <>
      <path d="M8 18H112" {...line} strokeWidth={4} />
      <path d="M8 18q8.5 16 17.300 0 8.5 16 17.300 0 8.5 16 17.300 0 8.5 16 17.300 0 8.5 16 17.300 0 8.5 16 17.300 0Z" fill={red} {...line} />
      <Person x={34} y={98} size={0.95} hair="long" shirt={teal} legs={false} />
      <rect x={8} y={74} width={104} height={20} fill="#d99a5f" {...line} />
      <At x={82} y={60}><Cake /></At>
      <path d="M118 44 100 54M100 54l8-1M100 54l3-7" fill="none" {...line} strokeWidth={3.4} />
    </>
  ),
  "late-bus": (
    <>
      <Ground />
      <path d="M22 94V28" {...line} strokeWidth={4} />
      <rect x={10} y={14} width={24} height={18} rx={3} fill={blue} {...line} />
      <At x={22} y={23} s={0.38}><Bus /></At>
      <Person x={62} size={1.1} shirt={teal} mood="sad" left={[-16, -26]} right={[16, -22]} />
      <At x={98} y={30}><Clock late /></At>
      <path d="M86 88h.1M96 82h.1M106 88h.1" {...line} strokeWidth={6} />
    </>
  ),
  "quit-job": (
    <>
      <Ground />
      <Person x={38} size={1.15} {...friend} mood="flat" right={[20, -20]} />
      <rect x={58} y={64} width={26} height={18} rx={3} fill={brown} {...line} />
      <path d="M66 64q5-7 10 0" fill="none" {...line} />
      <rect x={92} y={30} width={22} height={64} fill={orange} {...line} />
      <circle cx={97} cy={64} r={2} fill={ink} />
      <At x={76} y={42} s={0.9}><Arrow /></At>
    </>
  ),
  "give-nice": (
    <>
      <Ground />
      <Person x={34} size={1.2} hair="long" shirt={teal} right={[24, -26]} />
      <Person x={94} size={0.78} {...kid} mood="open" left={[-20, -40]} />
      <At x={70} y={58} s={0.8}><Cake /></At>
    </>
  ),
  "eat-save-soup": (
    <>
      <Person x={30} y={92} {...speaker} mood="open" legs={false} right={[17, -30]} />
      <Table y={76} />
      <At x={52} y={64} s={0.5}><Rice /></At>
      <path d="M70 75V60H102V75Z" fill={teal} {...line} />
      <path d="M68 60H104M86 60V54" {...line} strokeWidth={3.4} />
      <path d="M86 24v14M80 33l6 7 6-7" fill="none" {...line} stroke={green} strokeWidth={3.6} />
    </>
  ),
  "wait-to-eat": (
    <>
      <Person x={34} y={92} {...speaker} mood="flat" legs={false} />
      <Table y={76} />
      <At x={60} y={64} s={0.5}><Rice /></At>
      <At x={90} y={64} s={0.5}><Rice /></At>
      <At x={84} y={30} s={1.2}><Clock /></At>
    </>
  ),
  "bring-soup": (
    <>
      <Ground />
      <Person x={30} {...speaker} right={[20, -26]} />
      <At x={60} y={62} s={0.7}><Bowl fill={orange} steam /></At>
      <Person x={96} {...friend} left={[-14, -24]} />
      <At x={64} y={30} s={0.9}><Arrow /></At>
    </>
  ),
  "cook-for-them": (
    <>
      <Person x={30} y={94} {...speaker} right={[18, -24]}>
        <path d="M-10-62C-20-76-4-82 0-76 4-82 20-76 10-62Z" fill="#fffdf8" {...line} />
      </Person>
      <At x={64} y={70} s={0.8}><Pan /></At>
      <Person x={100} y={94} size={0.9} {...friend} />
    </>
  ),
  "not-coming": <><At x={60} y={52} s={2}><CalendarPage><path d="M-6-3c0-7 12-7 12 0 0 5-6 4-6 9M0 9v.1" fill="none" stroke={red} strokeWidth={4} strokeLinecap="round" /></CalendarPage></At><At x={96} y={80}><Cross /></At></>,
  coming: <At x={60} y={52} s={2}><CalendarPage><Check /></CalendarPage></At>,
  "coming-late": <><At x={60} y={52} s={2}><CalendarPage><Check /></CalendarPage></At><At x={92} y={76} s={1.1}><Clock late /></At></>,
  "you-come": (
    <>
      <At x={34} y={50} s={1.5}><CalendarPage /></At>
      <Person x={92} {...friend} mood="open" left={[-22, -44]} />
    </>
  ),
  soup: <><Ground /><At x={60} y={58} s={1.9}><Bowl fill={orange} steam /></At></>,
  candy: (
    <>
      <path d="M40 50 16 34q6 16 0 32ZM80 50l24-16q-6 16 0 32Z" fill={yellow} {...line} strokeWidth={3} />
      <circle cx={60} cy={50} r={24} fill={red} {...line} strokeWidth={3} />
      <path d="M46 36q12 12 6 34M62 27q12 18 8 44" fill="none" stroke="#fffdf8" strokeWidth={5} strokeLinecap="round" />
    </>
  ),
  crab: (
    <>
      <Ground />
      <path d="M34 66 16 78M36 74 24 90M86 66l18 12M84 74l12 16M34 54 20 40M86 54l14-14" fill="none" {...line} strokeWidth={4} />
      <path d="M22 42C6 38 8 20 20 18l1 11 9-9c6 10 2 20-8 22ZM98 42c16-4 14-22 2-24l-1 11-9-9c-6 10-2 20 8 22Z" fill={red} {...line} strokeWidth={3} />
      <ellipse cx={60} cy={62} rx={30} ry={20} fill={red} {...line} strokeWidth={3} />
      <path d="M52 44V34M68 44V34" {...line} />
      <circle cx={52} cy={32} r={4} fill="#fffdf8" {...line} />
      <circle cx={68} cy={32} r={4} fill="#fffdf8" {...line} />
      <path d="M52 66q8 6 16 0" fill="none" {...line} />
    </>
  ),
  shoe: (
    <>
      <Ground />
      <path d="M22 32c8 8 20 8 28 0l5 14c14 10 28 12 40 17 8 3 8 19-2 19H24c-9-10-9-34-2-50Z" fill={teal} {...line} strokeWidth={3} />
      <path d="M20 73h80" stroke="#fffdf8" strokeWidth={6} strokeLinecap="round" />
      <path d="m56 50 8-7M67 56l8-7" stroke="#fffdf8" strokeWidth={4} strokeLinecap="round" />
    </>
  ),
  cold: (
    <>
      <Snow x={18} y={22} /><Snow x={104} y={24} /><Snow x={14} y={62} /><Snow x={106} y={66} /><Snow x={96} y={46} />
      <Ground rx={26} />
      <Person x={60} size={1.25} hair="tuft" shirt={blue} mood="wavy" left={[7, -26]} right={[-7, -22]} />
      <path d="M36 44l-5 4 5 4-5 4M84 44l5 4-5 4 5 4" fill="none" {...line} strokeWidth={2} />
    </>
  ),
  hole: (
    <>
      <path d="M4 50H116V96H4Z" fill="#c98f5c" />
      <path d="M4 50H30C30 92 90 92 90 50H116" fill="none" {...line} strokeWidth={3} />
      <path d="M30 50C30 92 90 92 90 50Z" fill={ink} />
      <path d="M12 50q3-8 6 0M100 50q3-8 6 0" fill="none" stroke={green} strokeWidth={4} strokeLinecap="round" />
      <path d="M60 10v24M51 26l9 10 9-10" fill="none" {...line} strokeWidth={4} />
    </>
  ),
  book: (
    <>
      <Ground />
      <path d="M14 26c16-7 32-4 46 4v54c-14-8-30-11-46-4Z" fill="#fffdf8" {...line} strokeWidth={3} />
      <path d="M106 26c-16-7-32-4-46 4v54c14-8 30-11 46-4Z" fill={cream} {...line} strokeWidth={3} />
      <path d="M24 40c9-2 18-1 26 3M24 54c9-2 18-1 26 3M96 40c-9-2-18-1-26 3M96 54c-9-2-18-1-26 3" fill="none" stroke="#c8b498" strokeWidth={3} strokeLinecap="round" />
    </>
  ),
  tree: (
    <>
      <Ground />
      <path d="M54 92V56H66V92Z" fill={brown} {...line} strokeWidth={3} />
      <path d="M60 64c-34 6-42-24-20-30C38 6 82 6 80 34c22 6 14 36-20 30Z" fill={green} {...line} strokeWidth={3} />
    </>
  ),
  fish: (
    <>
      <path d="M82 50 108 30V70Z" fill={orange} {...line} strokeWidth={3} />
      <path d="M12 50C28 20 70 20 88 50 70 80 28 80 12 50Z" fill={orange} {...line} strokeWidth={3} />
      <circle cx={32} cy={45} r={3.6} fill={ink} />
      <path d="M46 34q10 16 0 32M60 40q6 10 0 20" fill="none" {...line} />
    </>
  ),
  rain: (
    <>
      <path d="M34 50C12 50 14 26 32 28 34 8 66 6 72 24 92 16 104 46 86 50Z" fill="#c9d2d6" {...line} strokeWidth={3} />
      <path d="M36 62l-5 12M56 62l-5 12M76 62l-5 12M46 80l-5 12M66 80l-5 12M88 78l-5 12" stroke="#5b9fc4" strokeWidth={4.6} strokeLinecap="round" />
    </>
  ),
  "grown-up": <><Ground rx={30} /><Person x={60} size={1.35} hair="long" shirt={teal} right={[14, -28]} /><rect x={74} y={42} width={12} height={21} rx={3} fill={ink} /></>,
  "with-child": <><Ground /><Person x={40} size={1.3} hair="long" shirt={teal} right={[22, -20]} /><Person x={86} size={0.85} {...kid} left={[-20, -28]} mood="open" /></>,
  several: <><Ground rx={52} /><Person x={24} size={1.02} {...grandma} /><Person x={60} size={1.2} shirt={teal} /><Person x={96} size={1.02} {...friend} /></>,
  "under-four": <><Ground rx={34} /><path d="M34 84C30 58 90 58 86 84Q60 98 34 84Z" fill={yellow} {...line} strokeWidth={3} /><circle cx={60} cy={44} r={22} fill={skin} {...line} strokeWidth={3} /><path d="M52 43v.1M68 43v.1" {...line} strokeWidth={5} /><path d="M54 53q6 6 12 0M58 22q4-10 9-2" fill="none" {...line} /></>,
  "four-up": <><Ground rx={30} /><Person x={60} size={1.3} {...kid} mood="open" left={[-22, -42]} right={[22, -42]} /></>,
  "spoken-a-lot": (
    <>
      <Person x={22} y={100} size={0.95} {...grandma} mood="open" legs={false} />
      <Person x={98} y={100} size={0.95} shirt={teal} mood="open" legs={false} />
      <Person x={60} y={100} size={0.72} {...kid} legs={false} />
      <Says x={28} y={18} w={34} h={20} /><Says x={92} y={18} w={34} h={20} tail={-1} />
      <path d="M17 18H39M81 18h22M17 13h12" stroke="#c8b498" strokeWidth={3} strokeLinecap="round" />
    </>
  ),
  "spoken-a-little": (
    <>
      <Person x={36} y={100} {...grandma} mood="open" legs={false} />
      <Says x={52} y={18} w={30} h={18} />
      <path d="M45 18h14" stroke="#c8b498" strokeWidth={3} strokeLinecap="round" />
      <At x={88} y={70} s={0.42}><g transform="translate(-60 -50)"><path d="M14 26c16-7 32-4 46 4v54c-14-8-30-11-46-4Z" fill="#fffdf8" {...line} strokeWidth={5} /><path d="M106 26c-16-7-32-4-46 4v54c14-8 30-11 46-4Z" fill={cream} {...line} strokeWidth={5} /></g></At>
    </>
  ),
  "not-spoken": <><Ground rx={28} /><Person x={60} size={1.3} {...kid} mood="flat" /></>,
  microphone: (
    <>
      <path d="M36 46c0 34 48 34 48 0M60 72V88M44 90H76" fill="none" {...line} strokeWidth={5} />
      <rect x={46} y={10} width={28} height={50} rx={14} fill={red} {...line} strokeWidth={3.4} />
      <path d="M52 26h8M52 36h8" stroke="#fffdf8" strokeWidth={4} strokeLinecap="round" />
    </>
  ),
  "said-it": face(<><path d="M48 42v.1M72 42v.1" {...line} strokeWidth={7} /><path d="M42 56q18 22 36 0Z" fill="#a8443a" {...line} strokeWidth={3.4} /></>, "#a9dcb3"),
  "said-some": face(<><path d="M48 44v.1M72 44v.1" {...line} strokeWidth={7} /><path d="M46 64q14 6 28-2" fill="none" {...line} strokeWidth={3.6} /></>, "#fbe0a4"),
  "said-nothing": face(<><path d="M43 46q5-5 10 0M67 46q5-5 10 0M52 66h16" fill="none" {...line} strokeWidth={3.6} /></>, "#d6e6ea"),
  "level-0": (
    <>
      <Ground />
      <Person x={34} {...grandma} right={[18, -34]} mood="smile" />
      <rect x={78} y={26} width={34} height={68} fill={orange} {...line} />
      <path d="M78 26 66 34V98L78 94Z" fill="#c98240" {...line} />
      <circle cx={84} cy={62} r={2.4} fill={ink} />
    </>
  ),
  "level-1": <><Ground /><Person x={32} size={1.05} shirt={teal} mood="open" right={[17, -40]} /><Person x={88} size={1.05} {...grandma} mood="open" left={[-17, -40]} /><Says x={44} y={13} w={24} h={16} /><Says x={76} y={13} w={24} h={16} tail={-1} /></>,
  "level-2": <><Person x={30} y={92} size={1.05} {...grandma} right={[20, -32]} legs={false} /><Person x={92} y={92} size={1.05} shirt={teal} mood="open" legs={false} left={[-14, -24]} /><Table y={76} /><At x={62} y={56} s={0.7}><Rice /></At><At x={40} y={68} s={0.4}><Bowl fill={orange} /></At></>,
  "level-3": <><Ground /><Person x={46} size={1.2} shirt={teal} right={[20, -14]} left={[-18, -16]} /><path d="M62 72H88L84 94H66Z" fill={yellow} {...line} /><path d="M66 72c0-14 16-14 16 0M72 72V58M78 70l6-12" fill="none" {...line} stroke={green} /><At x={100} y={34} s={0.7}><House /></At></>,
  "level-4": <><Ground /><Person x={30} size={1.05} {...grandma} mood="open" right={[18, -36]} /><Person x={92} size={1.05} shirt={teal} /><Says x={58} y={18} w={54} h={24} /><path d="M38 14H78M38 21H68" stroke="#c8b498" strokeWidth={3} strokeLinecap="round" /></>,
  "level-5": <><Ground /><Person x={30} size={1.05} {...grandma} mood="flat" /><Person x={92} size={1.05} shirt={teal} mood="open" left={[-18, -36]} /><Says x={46} y={17} w={30} h={24}><path d="M-4-4c0-6 9-6 9 0 0 4-4.5 3-4.5 7M.5 8v.1" fill="none" {...line} strokeWidth={3} /></Says></>,
  "level-6": <><Person x={22} y={96} size={0.9} {...grandma} mood="open" legs={false} /><Person x={48} y={96} size={0.9} shirt={teal} mood="open" legs={false} /><Person x={74} y={96} size={0.9} {...speaker} mood="open" legs={false} /><Person x={99} y={96} size={0.9} {...friend} mood="open" legs={false} /><Table y={82} /><At x={60} y={20} s={1.2}><Heart /></At></>,
} satisfies Record<string, ReactNode>;

export type PictureId = keyof typeof drawings;
export const levelPicture = (level: number): PictureId =>
  (["level-0", "level-1", "level-2", "level-3", "level-4", "level-5", "level-6"] as const)[Math.max(0, Math.min(6, level))];

/** Drawn, never named here. The control around it carries the words. */
export function Picture({ id }: { id: PictureId }) {
  return (
    <svg className="lc-picture" viewBox="0 0 120 100" aria-hidden="true" focusable="false">
      {drawings[id]}
    </svg>
  );
}
export const pictureIds = Object.keys(drawings) as PictureId[];
