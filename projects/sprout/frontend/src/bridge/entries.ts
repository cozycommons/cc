import type { GraphNode } from "../../../src/contracts/graph.ts";
import { lexKeyOf, type LaneType } from "../../../src/contracts/watch.ts";
import { bridges, coreNode } from "../graph/core";
import { syllablesOf, type Syllable } from "../words/syllables";

export type BridgeKind = "tone_shift" | "false_friend" | "regional" | "taiwan_reading" | "particle" | "cognate";

export interface BridgeSide {
  text: string;
  reading: string;
}

export interface BridgeEntry {
  id: string;
  canto: BridgeSide;
  mando: BridgeSide;
  gloss: string;
  kind: BridgeKind;
  badge: string;
  note?: string;
  patternIds?: { cantonese?: string; mandarin?: string };
  tonePairIds?: { cantonese?: string; mandarin?: string };
}

export interface BridgePart {
  text: string;
  reading: string;
  syllables: Syllable[] | null;
}

export const bridgeEntries: readonly BridgeEntry[] = [
  {
    id: "jyun4-loi4",
    canto: { text: "原來", reading: "jyun4 loi4" },
    mando: { text: "原來", reading: "yuán lái" },
    gloss: "so it turns out",
    kind: "tone_shift",
    badge: "Same word · T4 → T2",
    note: "Cantonese low-falling tone 4 regularly rises to Mandarin tone 2 in cognates.",
    patternIds: { cantonese: "jyun4-loi4", mandarin: "yuan2-lai2" },
    tonePairIds: { cantonese: "tone-bridge-4-to-2" },
  },
  {
    id: "kei4-sat6",
    canto: { text: "其實", reading: "kei4 sat6" },
    mando: { text: "其實", reading: "qí shí" },
    gloss: "actually",
    kind: "tone_shift",
    badge: "Same word · T4 → T2",
    note: "Same Traditional characters; Cantonese checked final -t (sat6) softens into Mandarin tone 2.",
    patternIds: { cantonese: "kei4-sat6", mandarin: "qi2-shi2" },
  },
  {
    id: "gan1-zyu6",
    canto: { text: "跟住", reading: "gan1 zyu6" },
    mando: { text: "然後", reading: "rán hòu" },
    gloss: "and then",
    kind: "false_friend",
    badge: "False friend! Mandarin 跟著 = physically follow",
    note: "Use 然後 to connect events in Taiwan Mandarin; 跟著 means walking or moving right behind someone.",
    patternIds: { cantonese: "gan1-zyu6", mandarin: "ran2-hou4" },
  },
  {
    id: "maai4-daan1",
    canto: { text: "埋單", reading: "maai4 daan1" },
    mando: { text: "結帳", reading: "jié zhàng" },
    gloss: "to get the bill",
    kind: "regional",
    badge: "Regional · HK 埋單 ↔ TW 結帳",
    note: "At restaurants in Taiwan, 結帳 is the everyday way to ask for the check.",
  },
  {
    id: "m4-gwaai3-zi1-dak1",
    canto: { text: "唔怪之得", reading: "m4 gwaai3 zi1 dak1" },
    mando: { text: "難怪", reading: "nán guài" },
    gloss: "no wonder",
    kind: "regional",
    badge: "Regional · HK 唔怪之得 ↔ TW 難怪",
    note: "Both link a new realization to why something happened.",
    patternIds: { cantonese: "m4-gwaai3-zi1-dak1", mandarin: "nan2-guai4" },
  },
  {
    id: "siu2-tim4",
    canto: { text: "少甜", reading: "siu2 tim4" },
    mando: { text: "微糖", reading: "wéi táng" },
    gloss: "less sweet / light sugar",
    kind: "regional",
    badge: "Regional · HK 少甜 ≠ TW 微糖 (~30%)",
    note: "Taiwan drink shops split sweetness into 半糖 (50%), 微糖 (~30%), 一分糖 (10%), and 無糖 (0%).",
  },
  {
    id: "syun3-laa1",
    canto: { text: "算啦", reading: "syun3 laa1" },
    mando: { text: "算了", reading: "suàn le" },
    gloss: "forget it",
    kind: "particle",
    badge: "Particle swap · 啦 → 了",
    note: "Shared verb 算 (T3 → T4); Cantonese softens with 啦 while Mandarin closes with neutral 了.",
    patternIds: { cantonese: "syun3-laa1", mandarin: "suan4-le" },
  },
  {
    id: "caa1-m4-do1",
    canto: { text: "差唔多", reading: "caa1 m4 do1" },
    mando: { text: "差不多", reading: "chà bù duō" },
    gloss: "almost; about the same",
    kind: "cognate",
    badge: "Negator swap · 唔 → 不",
    note: "Colloquial Cantonese 唔 maps cleanly to 不 inside everyday compounds.",
    patternIds: { cantonese: "caa1-m4-do1" },
  },
  {
    id: "buy-or-sell",
    canto: { text: "買 / 賣", reading: "maai5 / maai6" },
    mando: { text: "買 / 賣", reading: "mǎi / mài" },
    gloss: "buy / sell",
    kind: "tone_shift",
    badge: "T5/6 → T3/4",
    note: "Cantonese low rising T5 dips to Mandarin T3; Cantonese low level T6 falls to Mandarin T4.",
    tonePairIds: { cantonese: "buy-or-sell-tones", mandarin: "buy-or-sell-things" },
  },
  {
    id: "maai5",
    canto: { text: "買", reading: "maai5" },
    mando: { text: "買", reading: "mǎi" },
    gloss: "to buy",
    kind: "tone_shift",
    badge: "Same word · T5 → T3",
    note: "Pairs with 賣 (T6 → T4) across both lanes.",
  },
  {
    id: "maai6",
    canto: { text: "賣", reading: "maai6" },
    mando: { text: "賣", reading: "mài" },
    gloss: "to sell",
    kind: "tone_shift",
    badge: "Same word · T6 → T4",
    note: "Pairs with 買 (T5 → T3) across both lanes.",
  },
  {
    id: "laap6-saap3",
    canto: { text: "垃圾", reading: "laap6 saap3" },
    mando: { text: "垃圾", reading: "lè sè" },
    gloss: "trash, garbage",
    kind: "taiwan_reading",
    badge: "Taiwan reading: 垃圾 = lè sè",
    note: "Standard Taiwan Mandarin reads 垃圾 as lè sè (not Mainland lā jī); Cantonese preserves final -p.",
  },
  {
    id: "soup-or-sugar",
    canto: { text: "湯 / 糖", reading: "tong1 / tong4" },
    mando: { text: "湯 / 糖", reading: "tāng / táng" },
    gloss: "soup / sugar",
    kind: "tone_shift",
    badge: "T1/4 → T1/2",
    note: "High level T1 stays T1 in Mandarin, while low falling T4 rises to Mandarin T2.",
    tonePairIds: { cantonese: "soup-or-sugar-tones", mandarin: "soup-or-sugar-mandarin" },
  },
  {
    id: "tong1",
    canto: { text: "湯", reading: "tong1" },
    mando: { text: "湯", reading: "tāng" },
    gloss: "soup",
    kind: "tone_shift",
    badge: "Same word · T1 → T1",
  },
  {
    id: "tong4",
    canto: { text: "糖", reading: "tong4" },
    mando: { text: "糖", reading: "táng" },
    gloss: "sugar",
    kind: "tone_shift",
    badge: "Same word · T4 → T2",
  },
  {
    id: "jan1-wai6",
    canto: { text: "因為", reading: "jan1 wai6" },
    mando: { text: "因為", reading: "yīn wèi" },
    gloss: "because",
    kind: "tone_shift",
    badge: "Same word · T1/6 → T1/4",
    patternIds: { cantonese: "jan1-wai6", mandarin: "yin1-wei4" },
  },
  {
    id: "so2-ji5",
    canto: { text: "所以", reading: "so2 ji5" },
    mando: { text: "所以", reading: "suǒ yǐ" },
    gloss: "so, therefore",
    kind: "tone_shift",
    badge: "Same word · T2/5 → T3/3",
    patternIds: { cantonese: "so2-ji5", mandarin: "suo3-yi3" },
  },
  {
    id: "daan6-hai6",
    canto: { text: "但係", reading: "daan6 hai6" },
    mando: { text: "但是", reading: "dàn shì" },
    gloss: "but",
    kind: "cognate",
    badge: "Copula swap · 係 → 是 · T6 → T4",
    patternIds: { cantonese: "daan6-hai6", mandarin: "dan4-shi4" },
  },
  {
    id: "seoi1-jin4",
    canto: { text: "雖然", reading: "seoi1 jin4" },
    mando: { text: "雖然", reading: "suī rán" },
    gloss: "although",
    kind: "tone_shift",
    badge: "Same word · T1/4 → T1/2",
    patternIds: { cantonese: "seoi1-jin4", mandarin: "sui1-ran2" },
  },
  {
    id: "hou2-ci5",
    canto: { text: "好似", reading: "hou2 ci5" },
    mando: { text: "好像", reading: "hǎo xiàng" },
    gloss: "seems like",
    kind: "regional",
    badge: "Regional · HK 好似 ↔ TW 好像",
    patternIds: { cantonese: "hou2-ci5", mandarin: "hao3-xiang4" },
  },
  {
    id: "gong2-zan1",
    canto: { text: "講真", reading: "gong2 zan1" },
    mando: { text: "說真的", reading: "shuō zhēn de" },
    gloss: "honestly",
    kind: "regional",
    badge: "Verb swap · 講 → 說",
    patternIds: { cantonese: "gong2-zan1", mandarin: "shuo1-zhen1-de" },
  },
  {
    id: "bat1-gwo3",
    canto: { text: "不過", reading: "bat1 gwo3" },
    mando: { text: "不過", reading: "bú guò" },
    gloss: "though, but",
    kind: "tone_shift",
    badge: "Same word · T3 → T4",
    patternIds: { cantonese: "bat1-gwo3", mandarin: "bu2-guo4" },
  },
  {
    id: "ding6-hai6",
    canto: { text: "定係", reading: "ding6 hai6" },
    mando: { text: "還是", reading: "hái shì" },
    gloss: "or, in a question",
    kind: "regional",
    badge: "Regional · HK 定係 ↔ TW 還是",
    patternIds: { cantonese: "ding6-hai6", mandarin: "hai2-shi4" },
  },
  {
    id: "m4-zeon2",
    canto: { text: "唔准", reading: "m4 zeon2" },
    mando: { text: "別", reading: "bié" },
    gloss: "not allowed to / don't",
    kind: "regional",
    badge: "Regional · HK 唔准 ↔ TW 別",
    patternIds: { cantonese: "m4-zeon2", mandarin: "bie2" },
  },
  {
    id: "bun2-loi4",
    canto: { text: "本來", reading: "bun2 loi4" },
    mando: { text: "本來", reading: "běn lái" },
    gloss: "originally",
    kind: "tone_shift",
    badge: "Same word · T2/4 → T3/2",
    patternIds: { cantonese: "bun2-loi4" },
  },
  {
    id: "jat1-zau6",
    canto: { text: "一…就…", reading: "jat1 zau6" },
    mando: { text: "一…就…", reading: "yī jiù" },
    gloss: "as soon as",
    kind: "tone_shift",
    badge: "Same frame · T1/6 → T1/4",
    patternIds: { cantonese: "jat1-zau6", mandarin: "yi1-jiu4" },
  },
  {
    id: "jan1-wai6-so2-ji5",
    canto: { text: "因為…所以", reading: "jan1 wai6 so2 ji5" },
    mando: { text: "因為…所以", reading: "yīn wèi suǒ yǐ" },
    gloss: "because, so",
    kind: "tone_shift",
    badge: "Same frame · T1/6 → T1/4",
    patternIds: { cantonese: "jan1-wai6-so2-ji5", mandarin: "yin1-wei4-suo3-yi3" },
  },
  {
    id: "zung1-ji3",
    canto: { text: "鍾意", reading: "zung1 ji3" },
    mando: { text: "喜歡", reading: "xǐ huān" },
    gloss: "to like",
    kind: "regional",
    badge: "Regional · HK 鍾意 ↔ TW 喜歡",
  },
  {
    id: "zan1-hai6",
    canto: { text: "真係", reading: "zan1 hai6" },
    mando: { text: "真的", reading: "zhēn de" },
    gloss: "really",
    kind: "cognate",
    badge: "Colloquial swap · 係 → 的",
  },
  {
    id: "hou2-sik6",
    canto: { text: "好食", reading: "hou2 sik6" },
    mando: { text: "好吃", reading: "hǎo chī" },
    gloss: "tasty",
    kind: "regional",
    badge: "Verb swap · 食 → 吃",
  },
  {
    id: "ji5-wai4",
    canto: { text: "以為", reading: "ji5 wai4" },
    mando: { text: "以為", reading: "yǐ wéi" },
    gloss: "thought (wrongly)",
    kind: "tone_shift",
    badge: "Same word · T5/4 → T3/2",
  },
  {
    id: "ho2-ji5",
    canto: { text: "可以", reading: "ho2 ji5" },
    mando: { text: "可以", reading: "kě yǐ" },
    gloss: "can, may",
    kind: "tone_shift",
    badge: "Same word · T2/5 → T3/3",
  },
  {
    id: "dong1-jin4",
    canto: { text: "當然", reading: "dong1 jin4" },
    mando: { text: "當然", reading: "dāng rán" },
    gloss: "of course",
    kind: "tone_shift",
    badge: "Same word · T1/4 → T1/2",
  },
  {
    id: "daa2-syun3",
    canto: { text: "打算", reading: "daa2 syun3" },
    mando: { text: "打算", reading: "dǎ suàn" },
    gloss: "to plan",
    kind: "tone_shift",
    badge: "Same word · T2/3 → T3/4",
  },
  {
    id: "sat6-zoi6",
    canto: { text: "實在", reading: "sat6 zoi6" },
    mando: { text: "實在", reading: "shí zài" },
    gloss: "truly; solid",
    kind: "tone_shift",
    badge: "Same word · T6 → T4",
  },
  {
    id: "jing6-zan1",
    canto: { text: "認真", reading: "jing6 zan1" },
    mando: { text: "認真", reading: "rèn zhēn" },
    gloss: "serious",
    kind: "tone_shift",
    badge: "Same word · T6/1 → T4/1",
  },
  {
    id: "haang4-gaai1",
    canto: { text: "行街", reading: "haang4 gaai1" },
    mando: { text: "逛街", reading: "guàng jiē" },
    gloss: "to go window-shopping",
    kind: "false_friend",
    badge: "False friend! Cantonese 行 = walk, not 'okay'",
    note: "In Cantonese 行 means to walk; in Mandarin 行 is usually 'okay / capable', while strolling shops is 逛街.",
  },
  {
    id: "sik6-faan6",
    canto: { text: "食飯", reading: "sik6 faan6" },
    mando: { text: "吃飯", reading: "chī fàn" },
    gloss: "to have a meal",
    kind: "regional",
    badge: "Verb swap · 食 → 吃 · T6 → T4",
  },
  {
    id: "dei6-tit3",
    canto: { text: "地鐵", reading: "dei6 tit3" },
    mando: { text: "捷運", reading: "jié yùn" },
    gloss: "metro / rapid transit",
    kind: "regional",
    badge: "Regional · HK 地鐵 ↔ TW 捷運",
  },
  {
    id: "syut3-gwai6",
    canto: { text: "雪櫃", reading: "syut3 gwai6" },
    mando: { text: "冰箱", reading: "bīng xiāng" },
    gloss: "refrigerator",
    kind: "regional",
    badge: "Regional · HK 雪櫃 ↔ TW 冰箱",
  },
  {
    id: "ngai4-him2",
    canto: { text: "危險", reading: "ngai4 him2" },
    mando: { text: "危險", reading: "wéi xiǎn" },
    gloss: "dangerous",
    kind: "taiwan_reading",
    badge: "Taiwan reading: 危 = wéi (T2)",
    note: "Taiwan Mandarin keeps rising tone wéi (matching Cantonese T4 → T2), rather than flat wēi.",
  },
];

const byNodeId = new Map<string, BridgeEntry>();
const byLexKey = new Map<string, BridgeEntry>();
const byLaneText = new Map<string, BridgeEntry>();

for (const entry of bridgeEntries) {
  if (entry.patternIds?.cantonese) byNodeId.set(`pattern:${entry.patternIds.cantonese}`, entry);
  if (entry.patternIds?.mandarin) byNodeId.set(`pattern:${entry.patternIds.mandarin}`, entry);
  if (entry.tonePairIds?.cantonese) byNodeId.set(`tone_pair:${entry.tonePairIds.cantonese}`, entry);
  if (entry.tonePairIds?.mandarin) byNodeId.set(`tone_pair:${entry.tonePairIds.mandarin}`, entry);

  if (entry.id === "buy-or-sell") {
    byNodeId.set("tone_pair:tone-bridge-5-6-to-3-4", entry);
  }

  const cantoLex = lexKeyOf({ lane: "cantonese", word: entry.canto.text, reading: entry.canto.reading });
  const mandoLex = lexKeyOf({ lane: "mandarin", word: entry.mando.text, reading: entry.mando.reading });
  byLexKey.set(cantoLex, entry);
  byLexKey.set(mandoLex, entry);
  byNodeId.set(`word:${cantoLex}`, entry);
  byNodeId.set(`word:${mandoLex}`, entry);

  if (!byLaneText.has(`cantonese:${entry.canto.text}`)) byLaneText.set(`cantonese:${entry.canto.text}`, entry);
  if (!byLaneText.has(`mandarin:${entry.mando.text}`)) byLaneText.set(`mandarin:${entry.mando.text}`, entry);
}

function inferBadge(canto: BridgeSide, mando: BridgeSide): { kind: BridgeKind; badge: string } {
  const sameText = canto.text === mando.text;
  const cantoSyllables = syllablesOf("cantonese", canto.text, canto.reading);
  const mandoSyllables = syllablesOf("mandarin", mando.text, mando.reading);
  if (sameText && cantoSyllables && mandoSyllables && cantoSyllables.length === mandoSyllables.length) {
    const cantoTones = [...new Set(cantoSyllables.map((s) => s.tone))];
    const mandoTones = [...new Set(mandoSyllables.map((s) => s.tone))];
    if (cantoTones.length === 1 && mandoTones.length === 1) {
      return { kind: "tone_shift", badge: `Same word · T${cantoTones[0]} → T${mandoTones[0]}` };
    }
    const pairSummary = `${cantoSyllables.map((s) => s.tone).join("/")} → ${mandoSyllables.map((s) => s.tone).join("/")}`;
    return { kind: "tone_shift", badge: `Same word · T${pairSummary}` };
  }
  return { kind: "regional", badge: `Regional · HK ${canto.text} ↔ TW ${mando.text}` };
}

function fromCorePair(node: GraphNode, target: GraphNode): BridgeEntry | null {
  if (!("lane" in node) || !("reading" in node) || !("lane" in target) || !("reading" in target)) return null;
  if (node.lane === target.lane) return null;
  const cantoNode = node.lane === "cantonese" ? node : target;
  const mandoNode = node.lane === "mandarin" ? node : target;
  const canto: BridgeSide = { text: cantoNode.label, reading: cantoNode.reading };
  const mando: BridgeSide = { text: mandoNode.label, reading: mandoNode.reading };
  const { kind, badge } = inferBadge(canto, mando);
  return {
    id: `${cantoNode.id}__${mandoNode.id}`,
    canto,
    mando,
    gloss: node.gloss || target.gloss,
    kind,
    badge,
  };
}

export function lookupBridgeByNode(node: GraphNode): BridgeEntry | null {
  const direct = byNodeId.get(node.id);
  if (direct) return direct;

  if ("lane" in node && "reading" in node) {
    const lex = lexKeyOf({ lane: node.lane, word: node.label, reading: node.reading });
    const byLex = byLexKey.get(lex) ?? byLaneText.get(`${node.lane}:${node.label}`);
    if (byLex) return byLex;
  }

  const coreTargetId = bridges.get(node.id);
  if (!coreTargetId) return null;
  const target = coreNode(coreTargetId);
  if (!target) return null;
  return byNodeId.get(target.id) ?? fromCorePair(node, target);
}

export function lookupBridgeByWord(query: {
  lane: LaneType;
  word: string;
  reading?: string;
  lexKey?: string;
}): BridgeEntry | null {
  if (query.lexKey) {
    const exact = byLexKey.get(query.lexKey) ?? byNodeId.get(`word:${query.lexKey}`);
    if (exact) return exact;
    const coreTarget = coreNode(bridges.get(`word:${query.lexKey}`) ?? "");
    const selfNode = coreNode(`word:${query.lexKey}`);
    if (selfNode && coreTarget) return fromCorePair(selfNode, coreTarget);
  }
  if (query.reading) {
    const lex = lexKeyOf({ lane: query.lane, word: query.word, reading: query.reading });
    const exact = byLexKey.get(lex);
    if (exact) return exact;
  }
  return byLaneText.get(`${query.lane}:${query.word}`) ?? null;
}

export function splitBridgeSide(lane: LaneType, side: BridgeSide): BridgePart[] {
  const textParts = side.text.split(/\s*\/\s*/);
  const readingParts = side.reading.split(/\s*\/\s*/);
  if (textParts.length > 1 && textParts.length === readingParts.length) {
    return textParts.map((text, index) => ({
      text,
      reading: readingParts[index],
      syllables: syllablesOf(lane, text, readingParts[index]),
    }));
  }
  return [
    {
      text: side.text,
      reading: side.reading,
      syllables: side.text.includes("…") ? null : syllablesOf(lane, side.text, side.reading),
    },
  ];
}
