import { hanOf, type LaneType } from "../../../src/contracts/watch.ts";
import { coreGraph } from "../graph/core";
import { shuffled } from "../words/session";
import { syllablesOf, type Syllable } from "../words/syllables";

export interface WordTile {
  id: string;
  text: string;
  syllables: readonly Syllable[];
  isDistractor: boolean;
}

export interface TileRound {
  target: WordTile[];
  tiles: WordTile[];
}

export interface AssemblyCheck {
  complete: boolean;
  correct: boolean;
  placedCount: number;
  expectedCount: number;
}

// Common everyday HK Cantonese & Taiwan Mandarin multi-character chunks for natural segmentation.
const COMPOUND_CHUNKS: Record<LaneType, readonly string[]> = {
  cantonese: [
    "唔怪之得", "唔好意思", "差唔多", "好似", "原來", "其實", "跟住", "因為", "所以", "但係",
    "雖然", "講真", "算啦", "本來", "不過", "定係", "唔准", "唔係", "唔好", "唔想", "唔緊要",
    "唔小心", "唔該", "埋單", "少甜", "屋企人", "屋企", "香港人", "凍檸茶", "菠蘿包", "雞蛋仔",
    "生果", "奶茶", "餃子", "枕頭", "巴士", "海灘", "蛋糕", "驚喜", "爸爸", "爺爺", "嫲嫲",
    "阿明", "你好", "我叫", "開心", "識到", "食飯", "食麵", "返屋企", "返到", "出街", "落雨",
    "塞車", "遲到", "遲咗", "肚餓", "瞓覺", "瞓咗", "發夢", "零食", "好食", "好飲", "眼瞓",
    "時間", "聽日", "今餐", "下次", "快啲", "多陣", "我哋", "你哋", "佢哋", "喺度", "鍾意",
    "一人", "一半", "倒瀉", "抹乾", "洗手", "偷食", "着鞋", "煲好", "落鹽", "出面", "啱啱",
    "咁靜", "咁攰", "好攰", "好貴", "有啲", "打畀", "落車", "個鐘", "四個", "實在", "老實",
    "真係", "認真", "以為", "可以", "當然", "打算", "行街", "去街",
  ],
  mandarin: [
    "不好意思", "珍珠奶茶", "什麼時候", "差不多", "說真的", "原來", "其實", "然後", "因為", "所以",
    "但是", "好像", "雖然", "算了", "難怪", "結果", "還是", "不過", "反正", "本來", "以為",
    "可以", "當然", "打算", "結帳", "微糖", "去冰", "紅茶", "奶茶", "蔥抓餅", "垃圾車", "水果",
    "麵包", "枕頭", "市場", "鞋子", "小豬", "一樣", "爸媽", "小明", "台灣人", "你好", "我叫",
    "高興", "認識", "肚子餓", "肚子", "回家", "回到家", "到家", "出門", "下雨", "塞車", "遲到",
    "睡覺", "睡著", "時間", "明天", "今天", "下次", "放假", "我們", "你們", "他們", "這裡",
    "那裡", "什麼", "這麼", "怎麼", "好吃", "好喝", "很累", "很貴", "有點", "內用", "外帶",
    "謝謝", "老闆", "一杯", "一份", "一口", "小時", "四個", "擦乾淨", "打翻", "不小心", "洗手",
    "偷吃", "下車", "打給", "實在", "真的", "認真", "實在", "吃完", "先吃", "別吵", "別鬧",
    "還有", "沒有", "沒來", "不想", "不太",
  ],
};

// Curated natural distractors with verified tone readings per lane (100% open/original).
const DISTRACTOR_BANK: Record<LaneType, readonly { text: string; reading: string }[]> = {
  cantonese: [
    { text: "其實", reading: "kei4 sat6" },
    { text: "原來", reading: "jyun4 loi4" },
    { text: "跟住", reading: "gan1 zyu6" },
    { text: "但係", reading: "daan6 hai6" },
    { text: "不過", reading: "bat1 gwo3" },
    { text: "所以", reading: "so2 ji5" },
    { text: "好似", reading: "hou2 ci5" },
    { text: "算啦", reading: "syun3 laa1" },
    { text: "講真", reading: "gong2 zan1" },
    { text: "本來", reading: "bun2 loi4" },
    { text: "差唔多", reading: "caa1 m4 do1" },
    { text: "定係", reading: "ding6 hai6" },
    { text: "唔該", reading: "m4 goi1" },
    { text: "埋單", reading: "maai4 daan1" },
    { text: "少甜", reading: "siu2 tim4" },
    { text: "快啲", reading: "faai3 di1" },
    { text: "好食", reading: "hou2 sik6" },
    { text: "屋企", reading: "uk1 kei2" },
    { text: "唔緊要", reading: "m4 gan2 jiu3" },
    { text: "聽日", reading: "ting1 jat6" },
  ],
  mandarin: [
    { text: "其實", reading: "qí shí" },
    { text: "原來", reading: "yuán lái" },
    { text: "然後", reading: "rán hòu" },
    { text: "但是", reading: "dàn shì" },
    { text: "不過", reading: "bú guò" },
    { text: "所以", reading: "suǒ yǐ" },
    { text: "好像", reading: "hǎo xiàng" },
    { text: "算了", reading: "suàn le" },
    { text: "反正", reading: "fǎn zhèng" },
    { text: "結果", reading: "jié guǒ" },
    { text: "難怪", reading: "nán guài" },
    { text: "還是", reading: "hái shì" },
    { text: "差不多", reading: "chà bù duō" },
    { text: "結帳", reading: "jié zhàng" },
    { text: "微糖", reading: "wéi táng" },
    { text: "謝謝", reading: "xiè xie" },
    { text: "好吃", reading: "hǎo chī" },
    { text: "回家", reading: "huí jiā" },
    { text: "明天", reading: "míng tiān" },
    { text: "時間", reading: "shí jiān" },
  ],
};

const graphWordsByLane = (lane: LaneType): string[] => {
  const words = new Set<string>(COMPOUND_CHUNKS[lane]);
  for (const node of coreGraph.nodes) {
    if ((node.kind === "word" || node.kind === "pattern") && node.lane === lane && !node.label.includes("…")) {
      const clean = hanOf(node.label);
      if (clean.length >= 2) words.add(clean);
    }
  }
  return [...words].sort((a, b) => b.length - a.length);
};

const cachedVocab: Partial<Record<LaneType, string[]>> = {};

function vocabFor(lane: LaneType, extraWords?: readonly string[]): string[] {
  const base = (cachedVocab[lane] ??= graphWordsByLane(lane));
  if (!extraWords || extraWords.length === 0) return base;
  const merged = new Set(base);
  for (const word of extraWords) {
    const clean = hanOf(word);
    if (clean.length >= 2) merged.add(clean);
  }
  return [...merged].sort((a, b) => b.length - a.length);
}

export interface SegmentOptions {
  syllables?: readonly Syllable[] | null;
  extraWords?: readonly string[];
  charReadings?: ReadonlyMap<string, { reading: string; tone: number }>;
}

/**
 * Splits a sentence into natural multi-character word chunks while keeping each
 * character aligned with its exact Jyutping/Pinyin syllable and tone.
 */
export function segmentSentence(
  lane: LaneType,
  text: string,
  reading: string,
  options: SegmentOptions = {},
): WordTile[] {
  const hanChars = Array.from(hanOf(text));
  if (hanChars.length === 0) return [];

  const aligned =
    options.syllables && options.syllables.length === hanChars.length
      ? options.syllables
      : syllablesOf(lane, text, reading);

  const perChar: Syllable[] = aligned
    ? [...aligned]
    : hanChars.map((char) => {
        const found = options.charReadings?.get(char);
        return { char, reading: found?.reading ?? "", tone: found?.tone ?? (lane === "cantonese" ? 1 : 5) };
      });

  const vocab = vocabFor(lane, options.extraWords);
  const full = hanChars.join("");
  const tiles: WordTile[] = [];
  let cursor = 0;

  while (cursor < full.length) {
    let matched: string | null = null;
    for (const candidate of vocab) {
      if (candidate.length <= full.length - cursor && full.startsWith(candidate, cursor)) {
        matched = candidate;
        break;
      }
    }
    const len = matched ? matched.length : 1;
    const chunkText = full.slice(cursor, cursor + len);
    tiles.push({
      id: `t-${tiles.length}-${chunkText}`,
      text: chunkText,
      syllables: perChar.slice(cursor, cursor + len),
      isDistractor: false,
    });
    cursor += len;
  }

  return tiles;
}

export interface DistractorInput {
  target: readonly WordTile[];
  lane: LaneType;
  count: number;
  seed: string;
  extraPool?: readonly { text: string; reading: string }[];
}

export function pickDistractors({ target, lane, count, seed, extraPool = [] }: DistractorInput): WordTile[] {
  if (count <= 0) return [];
  const targetTexts = new Set(target.map((tile) => tile.text));
  const fullTarget = target.map((tile) => tile.text).join("");
  const seen = new Set<string>();
  const candidates: { text: string; reading: string }[] = [];

  for (const item of [...DISTRACTOR_BANK[lane], ...extraPool]) {
    const clean = hanOf(item.text);
    if (!clean || seen.has(clean) || targetTexts.has(clean) || fullTarget.includes(clean)) continue;
    seen.add(clean);
    candidates.push({ text: clean, reading: item.reading });
  }

  const picked = shuffled(candidates, `distract:${lane}:${seed}`).slice(0, count);
  return picked.map((entry, idx) => {
    const syls = syllablesOf(lane, entry.text, entry.reading) ?? Array.from(entry.text).map((char) => ({
      char,
      reading: "",
      tone: lane === "cantonese" ? 1 : 5,
    }));
    return {
      id: `d-${idx}-${entry.text}`,
      text: entry.text,
      syllables: syls,
      isDistractor: true,
    };
  });
}

function isSameOrder(tiles: readonly WordTile[], target: readonly WordTile[]): boolean {
  if (tiles.length < target.length) return false;
  return target.every((item, idx) => tiles[idx]?.text === item.text && !tiles[idx]?.isDistractor);
}

export interface BuildRoundOptions {
  lane: LaneType;
  text: string;
  reading: string;
  syllables?: readonly Syllable[] | null;
  kidsMode: boolean;
  seed: string;
  extraWords?: readonly string[];
  extraDistractors?: readonly { text: string; reading: string }[];
  charReadings?: ReadonlyMap<string, { reading: string; tone: number }>;
}

export function buildTileRound(options: BuildRoundOptions): TileRound {
  const target = segmentSentence(options.lane, options.text, options.reading, {
    syllables: options.syllables,
    extraWords: options.extraWords,
    charReadings: options.charReadings,
  });

  // Strictly 0 distractors in Kids mode; 1-2 smart distractors in Normal mode.
  const distractorCount = options.kidsMode ? 0 : target.length >= 4 ? 2 : target.length >= 2 ? 1 : 0;
  const distractors = pickDistractors({
    target,
    lane: options.lane,
    count: distractorCount,
    seed: options.seed,
    extraPool: options.extraDistractors,
  });

  const combined = [...target, ...distractors];
  const mixed = shuffled(combined, `round:${options.seed}`);

  // Guarantee the puzzle never starts already in exact target order when 2+ tiles exist.
  if (mixed.length >= 2 && isSameOrder(mixed, target)) {
    const swapIdx = mixed.length - 1;
    [mixed[0], mixed[swapIdx]] = [mixed[swapIdx], mixed[0]];
  }

  return { target, tiles: mixed };
}

export function validateAssembly(placed: readonly WordTile[], target: readonly WordTile[]): AssemblyCheck {
  const expectedCount = target.length;
  const placedCount = placed.length;
  if (placedCount !== expectedCount) {
    return { complete: false, correct: false, placedCount, expectedCount };
  }
  const correct = target.every((expected, index) => {
    const actual = placed[index];
    return actual !== undefined && !actual.isDistractor && actual.text === expected.text;
  });
  return { complete: true, correct, placedCount, expectedCount };
}
