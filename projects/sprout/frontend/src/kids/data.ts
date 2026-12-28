import { minimal_pairs as minimalPairs } from "../../../src/data/open-bank.json";
import phrasePacks from "../../../src/data/phrase-packs.json";
import { bundledText, type StarterLanguage } from "../languages";
import { coreGraph } from "../graph/core";
import { starterBites } from "../table/openBites";
import { tones } from "../tone/palette";
import { syllablesOf, type Syllable } from "../words/syllables";
import type { PictureId } from "./pictures";

export interface KidWord {
  id: string;
  text: string;
  english: string;
  syllables: readonly Syllable[];
}

export interface PictureRound {
  id: PictureId;
  picture: PictureId;
  target: KidWord;
  choices: readonly KidWord[];
}

export interface ToneRound {
  id: string;
  word: string;
  english: string;
  targetChar: string;
  targetReading: string;
  targetTone: number;
  syllables: readonly Syllable[];
  partnerWord: string;
  partnerReading: string;
  partnerEnglish: string;
  partnerTone: number;
  options: readonly number[];
}

export interface OrderTile {
  id: string;
  text: string;
  syllables: readonly Syllable[];
}

export interface OrderRound {
  id: string;
  text: string;
  english: string;
  picture: PictureId | null;
  answer: readonly OrderTile[];
  bank: readonly OrderTile[];
}

function allBites(lane: StarterLanguage) {
  return starterBites[lane].flat();
}

function allPackItems() {
  return phrasePacks.packs.flatMap((pack) => pack.items);
}

function bitePhrase(lane: StarterLanguage, biteId: string, phraseIndex: number) {
  const bite = allBites(lane).find((entry) => entry.id === biteId);
  const phrase = bite && "phrases" in bite ? bite.phrases[phraseIndex] : undefined;
  if (!phrase) throw new Error(`Missing bite ${biteId}[${phraseIndex}]`);
  return phrase;
}

function packItem(lane: StarterLanguage, text: string) {
  const item = allPackItems().find((entry) => bundledText(entry, lane).text === text);
  if (!item) throw new Error(`Missing phrase pack item ${text}`);
  const raw = lane === "cantonese" ? item.canto_tones : item.mando_tones;
  const syllables: Syllable[] = raw.map(({ char, reading, tone }) => ({ char, reading, tone }));
  return { text, english: item.english, syllables };
}

function sliceWord(syllables: readonly Syllable[], target: string): Syllable[] {
  const chars = Array.from(target);
  for (let start = 0; start <= syllables.length - chars.length; start += 1) {
    if (chars.every((char, offset) => syllables[start + offset].char === char)) {
      return syllables.slice(start, start + chars.length);
    }
  }
  throw new Error(`Could not find ${target} in syllables`);
}

function coreWord(lane: StarterLanguage, label: string): KidWord {
  const node = coreGraph.nodes.find((entry) => entry.kind === "word" && entry.lane === lane && entry.label === label);
  if (!node || node.kind !== "word") throw new Error(`Missing core word ${lane}:${label}`);
  const syllables = syllablesOf(lane, node.label, node.reading);
  if (!syllables) throw new Error(`Invalid syllables for ${lane}:${label}`);
  return { id: `${lane}-${label}`, text: node.label, english: node.gloss, syllables };
}

interface PictureSpec {
  id: PictureId;
  english: string;
  from: (lane: StarterLanguage) => { text: string; syllables: readonly Syllable[]; english?: string };
}

const pictureSpecs: readonly PictureSpec[] = [
  {
    id: "cat",
    english: "cat",
    from: (lane) => ({
      text: "貓",
      syllables: sliceWord(
        bitePhrase(lane, lane === "cantonese" ? "family-cat-on-my-shoes" : "family-cat-on-the-shoes", 0).syllables,
        "貓",
      ),
    }),
  },
  {
    id: "dog",
    english: "dog",
    from: (lane) => ({
      text: "狗",
      syllables: sliceWord(
        packItem(lane, lane === "cantonese" ? "我鍾意呢隻狗。" : "我喜歡這隻狗。").syllables,
        "狗",
      ),
    }),
  },
  {
    id: "soup",
    english: "soup",
    from: (lane) => {
      const word = coreWord(lane, "湯");
      return { text: word.text, syllables: word.syllables, english: word.english };
    },
  },
  {
    id: "book",
    english: "book",
    from: (lane) => ({
      text: "書",
      syllables: sliceWord(
        packItem(lane, lane === "cantonese" ? "我睇咗佢本書。" : "我看了他的書。").syllables,
        "書",
      ),
    }),
  },
  {
    id: "pillow",
    english: "pillow",
    from: (lane) => ({
      text: "枕頭",
      syllables: sliceWord(
        bitePhrase(lane, lane === "cantonese" ? "family-big-as-a-pillow" : "family-bread-like-a-pillow", 0).syllables,
        "枕頭",
      ),
    }),
  },
  {
    id: "fruit",
    english: "fruit",
    from: (lane) => {
      const text = lane === "cantonese" ? "生果" : "水果";
      return {
        text,
        syllables: sliceWord(
          bitePhrase(lane, lane === "cantonese" ? "family-buying-or-selling" : "family-fruit-stand", 0).syllables,
          text,
        ),
      };
    },
  },
  {
    id: "shoes",
    english: "shoes",
    from: (lane) => {
      const text = lane === "cantonese" ? "鞋" : "鞋子";
      return {
        text,
        syllables: sliceWord(
          bitePhrase(
            lane,
            lane === "cantonese" ? "family-shoes-on" : "family-cat-on-the-shoes",
            lane === "cantonese" ? 0 : 1,
          ).syllables,
          text,
        ),
      };
    },
  },
  {
    id: "tea",
    english: "tea",
    from: (lane) => {
      const text = lane === "cantonese" ? "奶茶" : "紅茶";
      return {
        text,
        english: lane === "cantonese" ? "milk tea" : "black tea",
        syllables: sliceWord(
          bitePhrase(
            lane,
            lane === "cantonese" ? "family-hot-or-iced-milk-tea" : "family-scallion-pancake",
            lane === "cantonese" ? 0 : 1,
          ).syllables,
          text,
        ),
      };
    },
  },
  {
    id: "home",
    english: "home",
    from: (lane) => {
      const text = lane === "cantonese" ? "屋企" : "家";
      return {
        text,
        syllables: sliceWord(
          bitePhrase(lane, lane === "cantonese" ? "family-off-the-bus" : "family-call-you-after", 0).syllables,
          text,
        ),
      };
    },
  },
  {
    id: "sugar",
    english: "sugar",
    from: (lane) => {
      const word = coreWord(lane, "糖");
      return { text: word.text, syllables: word.syllables, english: word.english };
    },
  },
];

export function pictureRounds(lane: StarterLanguage): PictureRound[] {
  const words: { id: PictureId; word: KidWord }[] = pictureSpecs.map((spec) => {
    const resolved = spec.from(lane);
    return {
      id: spec.id,
      word: {
        id: `${lane}-${spec.id}`,
        text: resolved.text,
        english: resolved.english ?? spec.english,
        syllables: resolved.syllables,
      },
    };
  });

  return words.map(({ id, word }, index) => {
    const d1 = words[(index + 3) % words.length].word;
    const d2 = words[(index + 6) % words.length].word;
    const trio = [word, d1, d2];
    const shift = (index + (lane === "cantonese" ? 0 : 1)) % trio.length;
    const choices = [...trio.slice(shift), ...trio.slice(0, shift)];
    return { id, picture: id, target: word, choices };
  });
}

function toneChoices(lane: StarterLanguage, targetTone: number, partnerTone: number, seed: number): number[] {
  const pool = tones[lane]
    .map((entry) => entry.tone)
    .filter((tone) => tone !== targetTone && tone !== partnerTone && (lane === "cantonese" || tone <= 4));
  const third = pool[seed % pool.length];
  return [targetTone, partnerTone, third].sort((a, b) => a - b);
}

export function toneRounds(lane: StarterLanguage): ToneRound[] {
  const pairs = minimalPairs[lane];
  const rounds: ToneRound[] = [];
  for (let index = 0; index < pairs.length; index += 1) {
    const pair = pairs[index];
    const sideA = syllablesOf(lane, pair.a.hanzi, pair.a.reading);
    const sideB = syllablesOf(lane, pair.b.hanzi, pair.b.reading);
    if (!sideA || !sideB) continue;
    const targetA = sideA.find((s) => s.char === pair.a.target_char);
    const targetB = sideB.find((s) => s.char === pair.b.target_char);
    if (!targetA || !targetB || targetA.tone === targetB.tone) continue;

    rounds.push({
      id: `${pair.id}-a`,
      word: pair.a.hanzi,
      english: pair.a.english,
      targetChar: targetA.char,
      targetReading: targetA.reading,
      targetTone: targetA.tone,
      syllables: sideA,
      partnerWord: pair.b.hanzi,
      partnerReading: targetB.reading,
      partnerEnglish: pair.b.english,
      partnerTone: targetB.tone,
      options: toneChoices(lane, targetA.tone, targetB.tone, index),
    });
    rounds.push({
      id: `${pair.id}-b`,
      word: pair.b.hanzi,
      english: pair.b.english,
      targetChar: targetB.char,
      targetReading: targetB.reading,
      targetTone: targetB.tone,
      syllables: sideB,
      partnerWord: pair.a.hanzi,
      partnerReading: targetA.reading,
      partnerEnglish: pair.a.english,
      partnerTone: targetA.tone,
      options: toneChoices(lane, targetB.tone, targetA.tone, index + 2),
    });
  }
  return rounds;
}

interface OrderSpec {
  id: string;
  picture: PictureId | null;
  chunks: readonly number[];
  source: () => { text: string; english: string; syllables: readonly Syllable[] };
}

function chunkTiles(id: string, syllables: readonly Syllable[], chunks: readonly number[]): OrderTile[] {
  const tiles: OrderTile[] = [];
  let cursor = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const slice = syllables.slice(cursor, cursor + chunks[i]);
    cursor += chunks[i];
    tiles.push({
      id: `${id}-${i}`,
      text: slice.map((s) => s.char).join(""),
      syllables: slice,
    });
  }
  if (cursor !== syllables.length) throw new Error(`Chunk mismatch for ${id}`);
  return tiles;
}

function shuffleTiles(tiles: readonly OrderTile[], seed: number): OrderTile[] {
  const n = tiles.length;
  const shift = (seed % (n - 1)) + 1;
  const rotated = [...tiles.slice(shift), ...tiles.slice(0, shift)];
  if (rotated.every((tile, index) => tile.id === tiles[index].id)) {
    return [...tiles].reverse();
  }
  return rotated;
}

const orderSpecs: Record<StarterLanguage, readonly OrderSpec[]> = {
  cantonese: [
    {
      id: "yue-cat",
      picture: "cat",
      chunks: [1, 1, 2],
      source: () => bitePhrase("cantonese", "family-cat-on-my-shoes", 0),
    },
    {
      id: "yue-shoes",
      picture: "shoes",
      chunks: [2, 1, 1],
      source: () => bitePhrase("cantonese", "family-shoes-on", 0),
    },
    {
      id: "yue-pillow",
      picture: "pillow",
      chunks: [2, 2, 1],
      source: () => bitePhrase("cantonese", "family-big-as-a-pillow", 0),
    },
    {
      id: "yue-dog",
      picture: "dog",
      chunks: [1, 2, 2, 1],
      source: () => packItem("cantonese", "我鍾意呢隻狗。"),
    },
    {
      id: "yue-grandpa",
      picture: "soup",
      chunks: [1, 2, 2],
      source: () => bitePhrase("cantonese", "family-call-grandpa", 0),
    },
    {
      id: "yue-hot",
      picture: null,
      chunks: [2, 1, 1, 1],
      source: () => packItem("cantonese", "今日好熱呀。"),
    },
  ],
  mandarin: [
    {
      id: "cmn-cat",
      picture: "cat",
      chunks: [1, 2, 1],
      source: () => bitePhrase("mandarin", "family-cat-on-the-shoes", 0),
    },
    {
      id: "cmn-fruit",
      picture: "fruit",
      chunks: [1, 1, 1, 2],
      source: () => bitePhrase("mandarin", "family-fruit-stand", 0),
    },
    {
      id: "cmn-dog",
      picture: "dog",
      chunks: [1, 2, 2, 1],
      source: () => packItem("mandarin", "我喜歡這隻狗。"),
    },
    {
      id: "cmn-truck",
      picture: null,
      chunks: [3, 1, 1],
      source: () => bitePhrase("mandarin", "family-no-garbage-truck", 0),
    },
    {
      id: "cmn-bites",
      picture: null,
      chunks: [1, 1, 1],
      source: () => bitePhrase("mandarin", "family-wash-hands-first", 0),
    },
  ],
};

export function orderRounds(lane: StarterLanguage): OrderRound[] {
  return orderSpecs[lane].map((spec, index) => {
    const phrase = spec.source();
    const answer = chunkTiles(spec.id, phrase.syllables, spec.chunks);
    return {
      id: spec.id,
      text: answer.map((tile) => tile.text).join(""),
      english: phrase.english,
      picture: spec.picture,
      answer,
      bank: shuffleTiles(answer, index + 1),
    };
  });
}
