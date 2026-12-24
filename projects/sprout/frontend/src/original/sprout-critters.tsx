import "./tokens-critters.css";
import "./sprout-critters.css";

export type CritterId =
  | "red-panda"
  | "brown-bear"
  | "formosan-bear"
  | "calico-cat"
  | "shiba"
  | "panda"
  | "frog"
  | "bunny";

export type CritterMood = "idle" | "listen" | "check" | "cheer";

type CritterArt = {
  grid: readonly string[];
  shutTop: number;
  shut: readonly string[];
  floatKeys?: readonly string[];
};

const KEYS = [
  "h",
  "A",
  "J",
  "e",
  "Q",
  "P",
  "p",
  "r",
  "L",
  "l",
  "f",
  "C",
  "D",
  "E",
  "d",
  "G",
  "g",
  "k",
  "K",
  "W",
  "w",
  "Y",
  "B",
  "b",
  "m",
  "M",
  "U",
  "u",
  "v",
  "S",
  "s",
  "t",
  "R",
  "X",
  "Z",
  "a",
  "c",
  "i",
  "N",
  "n",
] as const;

const ART: Record<CritterId, CritterArt> = {
  "red-panda": {
    floatKeys: ["l", "f"],
    grid: [
      "................................",
      ".............LL...LL............",
      "............LflL.LfLL...........",
      ".............LLlLLlL............",
      "..............LL................",
      "......AAAA..........AAAA........",
      ".....AQQQQA..AAAA..AQQQQA.......",
      ".....AQrrQAAACCCCAAQrrQQA.......",
      ".....AQrQCCDDDDDDDDCCQrQA.......",
      "......AACDDDEEEEDDDDCCAA........",
      ".....ACDDDDDDDDDDDDDDDDCA.......",
      "....ACDDDDDDDDDDDDDDDDDDCA......",
      "....ACDDQDDDDDDDDDDQDDDDCA......",
      "....ACDDQQDDDDDDDDQQDDDDCA......",
      "...ACDDeeeDDPPPPDDeeeDDDCA......",
      "...ACDDQeeDPPPPPPDQeeDDDCA......",
      "...ACPPeeePPeeeePPeeePPPCA......",
      "....APPPrrPPPeePPPrrPPPPA.......",
      "....AAPPPPPPPPPPPPPPPPAA........",
      "......AAAPPPPPPPPPPAAA..........",
      ".......AddddddddddddA.....AAA...",
      "......AdddPPPPPPPPdddA...ACCCA..",
      "......AdddPPPPPPPPdddA..ACDDCA..",
      "......AdddPPPPPPPPdddA..ACCCA...",
      "......AdddPPppppPPdddA..ACDDCA..",
      ".......AdddddddddddddAA.ACCCA...",
      "........Adddd....ddddAAACCCA....",
      "........Adddd....ddddAAAAAA.....",
      "........AAAA......AAAA..........",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 14,
    shut: [".......DDD........DDD...........", ".......eee........eee..........."],
  },
  "brown-bear": {
    grid: [
      "................................",
      "................................",
      "................................",
      ".....BBBBBB........BBBBBB.......",
      "....BbbbbbbB.BBBB.BbbbbbbB......",
      "...BbbmrrbmBBbbbbBBmbrrmbbB.....",
      "...BbbrrrbbmmmmmmmmbbrrrbbB.....",
      "...BbbmmmbbmMMMMMMmbbmmmbbB.....",
      "....BBbbmmmmmmmmmmmmmmbbBB......",
      ".....BbbmmmmmmmmmmmmmmbbB.......",
      "....BbbmmmmmmmmmmmmmmmmbbB......",
      "....BbbmmmmmmmmmmmmmmmmbbB......",
      "....BbbmeeemmmmmmmmeeembbB......",
      "....BbbmQeembPPPPbmQeembbB......",
      "....BbbmeeemPPeePPmeeembbB......",
      "....BbbmrrmmPPeePPmrrmmbbB......",
      ".....BbbmmmmPPPPPPmmmmbbB.......",
      "......BBbbmmmPPPPmmmbbBB........",
      "........BBbbbbbbbbbbBB..........",
      ".......BbbmmmmmmmmmmbbB.........",
      "......BbbmmPPPPPPPPmmbbB........",
      "......BbbmPPPPPPPPPPmbbB........",
      "......BbbmPPPPPPPPPPmbbB........",
      "......BbbmPPPppppPPPmbbB........",
      "......BbbmmPPPPPPPPmmbbB........",
      ".......BbbbmmmmmmmmbbbB.........",
      "........Bbbb......bbbB..........",
      "........Bbbb......bbbB..........",
      "........BBBB......BBBB..........",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 12,
    shut: ["........mmm........mmm..........", "........eee........eee.........."],
  },
  "formosan-bear": {
    grid: [
      "................................",
      "................................",
      "................................",
      "................................",
      "......JJJJ..........JJJJ........",
      ".....JUUUUJ..JJJJ..JUUUUJ.......",
      "....JUurUUJJUUUUUUJJUurUUJ......",
      "....JUrrUUUUvvvvUUUUrrUUJ.......",
      ".....JUUUUuuuuuuuuuuUUUUJ.......",
      ".....JUUuuuuuuuuuuuuuuUUJ.......",
      "....JUUuuuuuuuuuuuuuuuuUUJ......",
      "....JUUuuuuuuuuuuuuuuuuUUJ......",
      "....JUUeeeUUUUUUUUeeeUUUJ.......",
      "....JUUQeeUUPPPPUUQeeuUUJ.......",
      "....JUUeeeUPeeeePUeeeUUUJ.......",
      "....JUurUUUPPeePPUUuruUUJ.......",
      ".....JUUUUUPPPPPPUUUUUUJ........",
      "......JJUUUUPPPPUUUUJJ..........",
      "........JJUUUUUUUUJJ............",
      ".......JUUuuuuuuuuUUJ...........",
      "......JUUuPPuuuuPPuUUJ..........",
      "......JUUuuPPuuPPuuUUJ..........",
      "......JUUuuuPPPPuuuUUJ..........",
      "......JUUuuuuPPuuuuUUJ..........",
      "......JUUuuuuuuuuuuUUJ..........",
      ".......JUUUUuuuuUUUUJ...........",
      "........JUUU....UUUJ............",
      "........JUUU....UUUJ............",
      "........JJJJ....JJJJ............",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 12,
    shut: [".......uuu........uuu...........", ".......eee........eee..........."],
  },
  "calico-cat": {
    floatKeys: ["Y"],
    grid: [
      "................................",
      "................................",
      "................................",
      "................................",
      "......hhhh..........kkkk........",
      ".....hGGGGh........kKKKKk.......",
      "....hGGrGGh.hhhhhh.kKKrkKk......",
      "....hGrrGGhGGGGPPPkKrrKKk.......",
      "....hGGGGGGGGGPPPPkKKKKKk.......",
      "....hGGggGGGGGPPPPPPkkkkh.......",
      "...hGGGGGGPPPPPPPPPPPPPPPh......",
      "...hGGGGGPPPPPPPPPPPPPPPPh......",
      "...hGGPPPPPPPPPPPPPPPPPPPh......",
      "...hPPeeePPPPPPPPPPeeePPPh......",
      "...hPPQeePPPPPPPPPPQeePPPh......",
      "...hPPeeePPPPrrPPPPeeePPPh......",
      "...hPPrPPPPPPeePPPPPPrPPPh......",
      "....hPPPPPPPPPPPPPPPPPPPh.......",
      ".....hpPPPPPPPPPPPPPPPph........",
      "......hhWWWWWWWWWWWWWhh.........",
      ".......hWwwwwYYwwwwWh...........",
      "......hPPWWWWYYWWWWPPh....hh....",
      ".....hPPPPPPPPPPPPPPPPh..hGGh...",
      ".....hPPPPPPPPPPPPkkPPh..hGgh...",
      ".....hPPppPPPPPPkkKKPPh..hGGh...",
      ".....hPPppPPPPPPkkkkPPh..hPh....",
      "......hPPPPppppppppPPh..hPPh....",
      ".......hPPhh....hhPPhhhhPPh.....",
      ".......hhhh......hhhhhhhh.......",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 13,
    shut: ["......PPP..........PPP..........", "......eee..........eee.........."],
  },
  shiba: {
    floatKeys: ["Z"],
    grid: [
      "................................",
      "................................",
      "................................",
      "................................",
      "......hhhh..........hhhh........",
      ".....hSSSSh........hSSSSh.......",
      "....hSSrSSh.hhhhhh.hSSrSSh......",
      "....hSrrSShSSSSSSSShSSrrSh......",
      "....hSSSSSSssssssssSSSSSSh......",
      "....hSSSssssssssssssssSSSh......",
      "...hSSSssQQssssssssQQssSSSh.....",
      "...hSSSssssssssssssssssSSSh.....",
      "...hSSseeessssssssseeessSSh.....",
      "...hSSsQeessttttttssQeesSSh.....",
      "...hSSseeetttteetttteeessSh.....",
      "...hPPtttrtttttttttrtttPPPh.....",
      "....hPPPPttttttttttttPPPPh......",
      ".....hhPPPPttttttttPPPPhh.......",
      ".......hhWWWWWWWWWWWWhh.........",
      "......hSSWWwwwwwwwwWWSSh........",
      ".....hSSSssPPPPPPPPssSSSh..RRR..",
      ".....hSSSssPPPPPPPPssSSSh.RZXZR.",
      ".....hSSSssPPPPPPPPssSSShRXXRXXR",
      ".....hSSsssPPppppPPsssSShRRRRRRR",
      "......hSSssPPPPPPPPssSSh.RXXRXXR",
      ".......hSSSssssssssSSSh...RXXXR.",
      "........hPPh......hPPh.....RRR..",
      "........hPPh......hPPh..........",
      "........hhhh......hhhh..........",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 12,
    shut: [".......sss.........sss..........", ".......eee.........eee.........."],
  },
  panda: {
    floatKeys: ["f"],
    grid: [
      "................................",
      "................................",
      "................................",
      ".....JJJJJ..........JJJJJ.......",
      "....JUUUUUJ..hhhh..JUUUUUJ......",
      "....JUUuUUJhPPPPPPPhUUuUUJ......",
      "....JUUUUJhPQQQQQQPPhUUUUJ......",
      ".....JJJJhPPPPPPPPPPPhJJJJ......",
      "....hPPPPPPPPPPPPPPPPPPPPh......",
      "...hPPPPPPPPPPPPPPPPPPPPPPh.....",
      "...hPPPJJJJPPPPPPPPJJJJPPPh.....",
      "...hPPJUUUUJPPPPPPJUUUUJPPh.....",
      "...hPPJUeeeUPPPPPPUeeeUJPPh.....",
      "...hPPJUQeeUPPPPPPUQeeUJPPh.....",
      "...hPPJUeeeUPPeePPUeeeUJPPh.....",
      "...hPPrrJJJPPeeeePPJJJrrPPh.....",
      "....hPPPPPPPPPPPPPPPPPPPPh......",
      ".....hhPPPPPPPPPPPPPPPPhh.......",
      ".......JJUUUUUUUUUUUUJJ.........",
      "......JUUuUUUUUUUUUUuUUJ...LL...",
      ".....JUUuuUUPPPPPPUUuuUUJ.LflL..",
      ".....JUUuuUPPPPPPPPUuuUUJ..LL...",
      ".....JUUuuUPPPPPPPPUuuUUJ..lL...",
      "......JUUuUPPppppPPUuUUJ...lL...",
      ".......JUUUUPPPPPPUUUUJ....LL...",
      "........JUUU......UUUJ..........",
      "........JUUU......UUUJ..........",
      "........JJJJ......JJJJ..........",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 12,
    shut: ["........UUU........UUU..........", "........eee........eee.........."],
  },
  frog: {
    floatKeys: ["n"],
    grid: [
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "......LLLLL........LLLLL........",
      ".....LaaaaL........LaaaaL.......",
      "....LaaQQaaL.LLLL.LaaQQaaL......",
      "....LaQeeaaLLaaaaLLaaQeeaL......",
      "....LaeeeaaaaaaaaaaaaeeeaL......",
      "....LaaaaaccaccccaccaaaaaL......",
      "...LaaaaaaccccccccaaaaaaaaL.....",
      "...LaaaaaaaaaaaaaaaaaaaaaaL.....",
      "...LaarrraaaaaaaaaaaarrraaL.....",
      "...LaarrraaaLLLLLLaaarrraaL.....",
      "....LaaaaaaLiiiiiiLaaaaaaL......",
      ".....LLaaaaaiiiiiiaaaaaLL.......",
      ".......LLLLaiiiiiiaLLLL.........",
      "......LaaaaaiiiiiiaaaaaL...NN...",
      ".....LaaaaaaiiiiiiaaaaaaL.NnnN..",
      ".....LaaaaaaiiiiiiaaaaaaL.NnnN..",
      ".....LaaaaaiiiiiiiiaaaaaL..NN...",
      "......LaaaaiiiiiiiiaaaaL........",
      ".......LaaaiiiiiiiiaaaL.........",
      "........LLaaaaaaaaaaLL..........",
      ".......LaaaL......LaaaL.........",
      ".......LaaaL......LaaaL.........",
      ".......LLLL........LLLL.........",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 8,
    shut: ["......aaa............aaa........", "......eee............eee........"],
  },
  bunny: {
    floatKeys: ["r"],
    grid: [
      "................................",
      "........hhh........hhh..........",
      ".......hPPPh......hPPPh.........",
      ".......hPrPh......hPrPh.........",
      ".......hPrPh......hPrPh.........",
      ".......hPrPh......hPrPh.........",
      ".......hPrPh......hPrPh.........",
      ".......hPPPh.hhhh.hPPPh.........",
      ".......hPPPPPPPPPPPPPPh.........",
      ".....hhPPQQQQQQQQQQPPPhh........",
      "....hPPPPPPPPPPPPPPPPPPPh.......",
      "...hPPPPPPPPPPPPPPPPPPPPPh......",
      "...hPPPeeePPPPPPPPPPeeePPh......",
      "...hPPPQeePPPPPPPPPPQeePPh......",
      "...hPPPeeePPPPrrPPPPeeePPh......",
      "...hPPrrPPPPPPrrPPPPPrrPPh......",
      "....hPPPPPPPPPPPPPPPPPPPh.......",
      ".....hhPPPPPPPPPPPPPPPhh........",
      ".......hhPPPPPPPPPPPhh..........",
      "......hPPPpPPPPPPpPPPPh.........",
      ".....hPPPPpPPPPPPpPPPPPh..hh....",
      ".....hPPPPpPPPPPPpPPPPPh.hQQh...",
      ".....hPPPPppppppppPPPPPh.hQPh...",
      "......hPPPPPPPPPPPPPPPh...hh....",
      ".......hPPPPPPPPPPPPPh..........",
      "........hPPh......hPPh..........",
      "........hPPh......hPPh..........",
      "........hhhh......hhhh..........",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
    shutTop: 12,
    shut: [".......PPP..........PPP.........", ".......eee..........eee........."],
  },
};

type EncodedPath = { key: string; d: string; cls: string };
type EncodedCritter = {
  body: EncodedPath[];
  floating: EncodedPath[];
  shut: EncodedPath[];
};

const cache = new Map<CritterId, EncodedCritter>();

function buildPaths(
  grid: readonly string[],
  topOffset: number,
  predicate: (key: string) => boolean,
  extraCls: string,
): EncodedPath[] {
  const out: EncodedPath[] = [];
  for (const key of KEYS) {
    if (!predicate(key)) continue;
    let d = "";
    for (let y = 0; y < grid.length; y += 1) {
      const row = grid[y] ?? "";
      let x = 0;
      while (x < row.length) {
        if (row[x] !== key) {
          x += 1;
          continue;
        }
        let w = 1;
        while (x + w < row.length && row[x + w] === key) w += 1;
        d += `M${x} ${y + topOffset}.5h${w}`;
        x += w;
      }
    }
    if (!d) continue;
    const cls = [
      extraCls,
      key === "J" ? "sprout-critter-dark-edge" : "",
      key === "h" || key === "A" ? "sprout-critter-cocoa-edge" : "",
    ]
      .filter(Boolean)
      .join(" ");
    out.push({ key, d, cls });
  }
  return out;
}

function encode(id: CritterId): EncodedCritter {
  const existing = cache.get(id);
  if (existing) return existing;
  const art = ART[id];
  const floatSet = new Set(art.floatKeys ?? []);
  const encoded: EncodedCritter = {
    body: buildPaths(art.grid, 0, (k) => !floatSet.has(k), ""),
    floating: buildPaths(art.grid, 0, (k) => floatSet.has(k), "sprout-critter-float"),
    shut: buildPaths(art.shut, art.shutTop, () => true, ""),
  };
  cache.set(id, encoded);
  return encoded;
}

export const ALL_CRITTERS: readonly CritterId[] = [
  "red-panda",
  "brown-bear",
  "formosan-bear",
  "calico-cat",
  "shiba",
  "panda",
  "frog",
  "bunny",
];

/** Pick a recurring animal companion deterministically by context + day so the whole crew shows up naturally. */
export function critterFor(
  surface: "home" | "voice" | "review" | "shows" | "words" | "comeback",
  language: "cantonese" | "mandarin" = "cantonese",
  seed = 0,
): CritterId {
  const pools: Record<typeof surface, readonly CritterId[]> = {
    home:
      language === "cantonese"
        ? ["red-panda", "calico-cat", "brown-bear", "shiba"]
        : ["brown-bear", "formosan-bear", "red-panda", "panda"],
    voice: language === "cantonese" ? ["calico-cat", "shiba"] : ["brown-bear", "formosan-bear"],
    review: ["shiba", "panda", "brown-bear"],
    shows: ["frog", "calico-cat"],
    words: ["panda", "formosan-bear"],
    comeback: ["bunny", "red-panda"],
  };
  const pool = pools[surface];
  return pool[Math.abs(seed) % pool.length] ?? "red-panda";
}

export function SproutCritter({
  id,
  size = 64,
  mood = "idle",
}: {
  id: CritterId;
  size?: 32 | 48 | 64 | 80;
  mood?: CritterMood;
}) {
  const encoded = encode(id);
  return (
    <svg
      className={`sprout-critter sprout-critter-${size} sprout-critter-${mood}`}
      viewBox="0 0 32 32"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {encoded.body.map((p) => (
        <path
          key={p.key}
          className={p.cls || undefined}
          stroke={`var(--critter-${p.key})`}
          d={p.d}
        />
      ))}
      {encoded.floating.map((p) => (
        <path
          key={p.key}
          className={p.cls || undefined}
          stroke={`var(--critter-${p.key})`}
          d={p.d}
        />
      ))}
      {encoded.shut.length > 0 && (
        <g className="sprout-critter-blink">
          {encoded.shut.map((p) => (
            <path key={p.key} stroke={`var(--critter-${p.key})`} d={p.d} />
          ))}
        </g>
      )}
    </svg>
  );
}
