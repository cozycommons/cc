import type { GraphEdge, GraphNode } from "../../../src/contracts/graph.ts";
import { lexKeyOf, type LaneType } from "../../../src/contracts/watch.ts";
import type { Graph } from "./model.ts";

export interface PatternNote {
  how: string;
  template: string;
  example: { text: string; reading: string; english: string };
}

interface PatternSeed extends PatternNote {
  lane: LaneType;
  id: string;
  label: string;
  reading: string;
  gloss: string;
  buildsOn?: string[];
}

const note = (how: string, template: string, text: string, reading: string, english: string): PatternNote => ({
  how,
  template,
  example: { text, reading, english },
});

const pattern = (
  lane: LaneType,
  id: string,
  label: string,
  reading: string,
  gloss: string,
  detail: PatternNote,
  buildsOn?: string[],
): PatternSeed => ({ lane, id, label, reading, gloss, buildsOn, ...detail });

const patterns: PatternSeed[] = [
  pattern("cantonese", "jyun4-loi4", "原來", "jyun4 loi4", "so it turns out",
    note("Marks the moment you find something out.", "原來 + what you just learned",
      "原來你喺度！", "jyun4 loi4 nei5 hai2 dou6", "Oh, so you're here!")),
  pattern("cantonese", "kei4-sat6", "其實", "kei4 sat6", "actually",
    note("Softens a correction or lets on how things really are.", "其實 + what you really mean + 啫 or 㗎",
      "其實我唔係好肚餓啫。", "kei4 sat6 ngo5 m4 hai6 hou2 tou5 ngo6 ze1", "Actually, I'm just not that hungry.")),
  pattern("cantonese", "gan1-zyu6", "跟住", "gan1 zyu6", "and then",
    note("Keeps a story moving from one step to the next. In Mandarin say 然後, because 跟著 mostly means to follow.", "A，跟住 B",
      "我食咗飯，跟住就返咗屋企。", "ngo5 sik6 zo2 faan6, gan1 zyu6 zau6 faan1 zo2 uk1 kei2", "I ate, and then I went home.")),
  pattern("cantonese", "jan1-wai6", "因為", "jan1 wai6", "because",
    note("Gives the reason first.", "因為 A，所以 B",
      "因為落雨，我哋冇出街。", "jan1 wai6 lok6 jyu5, ngo5 dei6 mou5 ceot1 gaai1", "Because it rained, we didn't go out.")),
  pattern("cantonese", "daan6-hai6", "但係", "daan6 hai6", "but",
    note("Turns the sentence the other way.", "A，但係 B",
      "我想去，但係冇時間。", "ngo5 soeng2 heoi3, daan6 hai6 mou5 si4 gaan3", "I want to go, but I don't have time.")),
  pattern("cantonese", "hou2-ci5", "好似", "hou2 ci5", "seems like",
    note("Says how something looks or feels without claiming it is so.", "好似 A 噉",
      "佢好似好攰噉。", "keoi5 hou2 ci5 hou2 gui6 gam2", "They seem really tired.")),
  pattern("cantonese", "so2-ji5", "所以", "so2 ji5", "so, therefore",
    note("Lands the result after a reason.", "因為 A，所以 B",
      "塞車，所以遲咗。", "sak1 ce1, so2 ji5 ci4 zo2", "There was traffic, so I'm late."),
    ["jan1-wai6"]),
  pattern("cantonese", "gong2-zan1", "講真", "gong2 zan1", "honestly",
    note("Warns that a frank opinion is coming.", "講真，+ your real opinion",
      "講真，我唔想去。", "gong2 zan1, ngo5 m4 soeng2 heoi3", "Honestly, I don't want to go."),
    ["kei4-sat6"]),
  pattern("cantonese", "seoi1-jin4", "雖然", "seoi1 jin4", "although",
    note("Grants one point before the one that matters.", "雖然 A，但係 B",
      "雖然好貴，但係好食。", "seoi1 jin4 hou2 gwai3, daan6 hai6 hou2 sik6", "It's pricey, but it's tasty."),
    ["so2-ji5", "daan6-hai6"]),
  pattern("cantonese", "jat1-zau6", "一…就…", "jat1 zau6", "as soon as",
    note("Ties two actions that happen back to back.", "一 A 就 B",
      "我一返到屋企就瞓覺。", "ngo5 jat1 faan1 dou3 uk1 kei2 zau6 fan3 gaau3", "I go to bed as soon as I get home."),
    ["gan1-zyu6"]),
  pattern("cantonese", "syun3-laa1", "算啦", "syun3 laa1", "forget it",
    note("Lets something go, kindly or wearily.", "算啦，+ what happens instead",
      "算啦，下次先啦。", "syun3 laa1, haa6 ci3 sin1 laa1", "Forget it, next time.")),
  pattern("cantonese", "ji5-wai4-jyun4-loi4", "以為…原來", "ji5 wai4 jyun4 loi4", "thought, but it turns out",
    note("Sets up what you believed, then what was true.", "以為 A，原來 B",
      "我以為你走咗，原來你喺度。", "ngo5 ji5 wai4 nei5 zau2 zo2, jyun4 loi4 nei5 hai2 dou6", "I thought you'd left, but you're right here."),
    ["jyun4-loi4"]),
  pattern("cantonese", "m4-gwaai3-zi1-dak1", "唔怪之得", "m4 gwaai3 zi1 dak1", "no wonder",
    note("Says the thing you just learned explains everything.", "唔怪之得 + what now makes sense",
      "唔怪之得你咁攰。", "m4 gwaai3 zi1 dak1 nei5 gam3 gui6", "No wonder you're so tired."),
    ["jyun4-loi4"]),
  pattern("cantonese", "bun2-loi4", "本來", "bun2 loi4", "originally",
    note("Says how things were, or were meant to be, before they changed.", "本來 A，但係 B",
      "我本來打算返屋企。", "ngo5 bun2 loi4 daa2 syun3 faan1 uk1 kei2", "I was going to go home."),
    ["kei4-sat6"]),
  pattern("cantonese", "hou2-ci5-gam2", "好似…噉", "hou2 ci5 gam2", "just like",
    note("Compares one thing to another.", "好似 + thing + 噉",
      "好似發夢噉。", "hou2 ci5 faat3 mung6 gam2", "It's like a dream."),
    ["hou2-ci5"]),
  pattern("cantonese", "dou3-hou2-ci5", "到好似…噉", "dou3 hou2 ci5 gam2", "so much that it's like",
    note("Exaggerates by saying how far something goes.", "adjective + 到好似 + thing + 噉",
      "隻貓肥到好似個波噉。", "zek3 maau1 fei4 dou3 hou2 ci5 go3 bo1 gam2", "The cat is so chubby it looks like a ball."),
    ["hou2-ci5-gam2"]),
  pattern("cantonese", "jan1-wai6-so2-ji5", "因為…所以", "jan1 wai6 so2 ji5", "because, so",
    note("Gives the reason and lands the result in one breath.", "因為 A，所以 B",
      "因為我肚餓，所以食咗先。", "jan1 wai6 ngo5 tou5 ngo6, so2 ji5 sik6 zo2 sin1", "I was hungry, so I ate first."),
    ["jan1-wai6", "so2-ji5"]),
  pattern("cantonese", "seoi1-jin4-daan6-hai6", "雖然…但係", "seoi1 jin4 daan6 hai6", "although, still",
    note("Admits one side, then makes your point.", "雖然 A，但係 B",
      "雖然好攰，但係好開心。", "seoi1 jin4 hou2 gui6, daan6 hai6 hou2 hoi1 sam1", "I'm tired, but I'm happy."),
    ["seoi1-jin4", "daan6-hai6"]),
  pattern("cantonese", "caa1-m4-do1", "差唔多", "caa1 m4 do1", "almost; about the same",
    note("Says something is nearly there or close enough.", "差唔多 + 得喇 or a number",
      "差唔多得喇。", "caa1 m4 do1 dak1 laa3", "Almost ready.")),
  pattern("cantonese", "bat1-gwo3", "不過", "bat1 gwo3", "though, but",
    note("Agrees first, then adds the catch. Softer than 但係.", "A，不過 B",
      "好食，不過有啲貴。", "hou2 sik6, bat1 gwo3 jau5 di1 gwai3", "It's tasty, though a bit pricey.")),
  pattern("cantonese", "ding6-hai6", "定係", "ding6 hai6", "or, in a question",
    note("Offers a choice inside a question.", "A 定係 B？",
      "食飯定係食麵？", "sik6 faan6 ding6 hai6 sik6 min6", "Rice or noodles?")),
  pattern("cantonese", "m4-zeon2", "唔准", "m4 zeon2", "not allowed to",
    note("Lays down a house rule, seriously or as a joke.", "唔准 + verb",
      "唔准食零食！", "m4 zeon2 sik6 ling4 sik6", "No snacking!")),

  pattern("mandarin", "qi2-shi2", "其實", "qí shí", "actually",
    note("Softens a correction or lets on how things really are.", "其實 + what you really mean",
      "其實我不太餓。", "qí shí wǒ bú tài è", "Actually, I'm not that hungry.")),
  pattern("mandarin", "ran2-hou4", "然後", "rán hòu", "and then",
    note("Keeps a story moving from one step to the next. Cantonese says 跟住 here. Mandarin 跟著 mostly means to follow.", "A，然後 B",
      "我吃完飯，然後就回家了。", "wǒ chī wán fàn, rán hòu jiù huí jiā le", "I ate, and then I went home.")),
  pattern("mandarin", "yin1-wei4", "因為", "yīn wèi", "because",
    note("Gives the reason first.", "因為 A，所以 B",
      "因為下雨，我們沒出門。", "yīn wèi xià yǔ, wǒ men méi chū mén", "Because it rained, we didn't go out.")),
  pattern("mandarin", "dan4-shi4", "但是", "dàn shì", "but",
    note("Turns the sentence the other way.", "A，但是 B",
      "我想去，但是沒時間。", "wǒ xiǎng qù, dàn shì méi shí jiān", "I want to go, but I don't have time.")),
  pattern("mandarin", "hao3-xiang4", "好像", "hǎo xiàng", "seems like",
    note("Says how something looks or feels without claiming it is so.", "好像 A",
      "他好像很累。", "tā hǎo xiàng hěn lèi", "They seem really tired.")),
  pattern("mandarin", "suo3-yi3", "所以", "suǒ yǐ", "so, therefore",
    note("Lands the result after a reason.", "因為 A，所以 B",
      "塞車，所以遲到了。", "sāi chē, suǒ yǐ chí dào le", "There was traffic, so I'm late."),
    ["yin1-wei4"]),
  pattern("mandarin", "yuan2-lai2", "原來", "yuán lái", "so it turns out",
    note("Marks the moment you find something out.", "原來 + what you just learned",
      "原來你在這裡！", "yuán lái nǐ zài zhè lǐ", "Oh, so you're here!")),
  pattern("mandarin", "shuo1-zhen1-de", "說真的", "shuō zhēn de", "honestly",
    note("Warns that a frank opinion is coming.", "說真的，+ your real opinion",
      "說真的，我不想去。", "shuō zhēn de, wǒ bù xiǎng qù", "Honestly, I don't want to go."),
    ["qi2-shi2"]),
  pattern("mandarin", "sui1-ran2", "雖然", "suī rán", "although",
    note("Grants one point before the one that matters.", "雖然 A，但是 B",
      "雖然很貴，但是很好吃。", "suī rán hěn guì, dàn shì hěn hǎo chī", "It's pricey, but it's tasty."),
    ["suo3-yi3", "dan4-shi4"]),
  pattern("mandarin", "yi1-jiu4", "一…就…", "yī jiù", "as soon as",
    note("Ties two actions that happen back to back.", "一 A 就 B",
      "我一回到家就睡覺。", "wǒ yì huí dào jiā jiù shuì jiào", "I go to bed as soon as I get home."),
    ["ran2-hou4"]),
  pattern("mandarin", "suan4-le", "算了", "suàn le", "forget it",
    note("Lets something go, kindly or wearily.", "算了，+ what happens instead",
      "算了，下次吧。", "suàn le, xià cì ba", "Forget it, next time.")),
  pattern("mandarin", "nan2-guai4", "難怪", "nán guài", "no wonder",
    note("Says the thing you just learned explains everything.", "難怪 + what now makes sense",
      "難怪你這麼累。", "nán guài nǐ zhè me lèi", "No wonder you're so tired."),
    ["yuan2-lai2"]),
  pattern("mandarin", "jie2-guo3", "結果", "jié guǒ", "and it ended up",
    note("Reveals how a story turned out, often not as planned.", "A，結果 B",
      "我等了很久，結果他沒來。", "wǒ děng le hěn jiǔ, jié guǒ tā méi lái", "I waited ages, and they never came."),
    ["ran2-hou4"]),
  pattern("mandarin", "hai2-shi4", "還是", "hái shì", "or, in a question",
    note("Offers a choice inside a question.", "A 還是 B？",
      "內用還是外帶？", "nèi yòng hái shì wài dài", "For here or to go?")),
  pattern("mandarin", "yin1-wei4-suo3-yi3", "因為…所以", "yīn wèi suǒ yǐ", "because, so",
    note("Gives the reason and lands the result in one breath.", "因為 A，所以 B",
      "因為我肚子餓，所以先吃了。", "yīn wèi wǒ dù zi è, suǒ yǐ xiān chī le", "I was hungry, so I ate first."),
    ["yin1-wei4", "suo3-yi3"]),
  pattern("mandarin", "bu2-guo4", "不過", "bú guò", "though, but",
    note("Agrees first, then adds the catch. Softer than 但是.", "A，不過 B",
      "好吃，不過有點貴。", "hǎo chī, bú guò yǒu diǎn guì", "It's tasty, though a bit pricey.")),
  pattern("mandarin", "fan3-zheng4", "反正", "fǎn zhèng", "anyway",
    note("Shrugs off whatever came before it.", "反正 + what stays true",
      "反正明天放假。", "fǎn zhèng míng tiān fàng jià", "It's a day off tomorrow anyway.")),
  pattern("mandarin", "bie2", "別", "bié", "don't",
    note("Tells someone to stop, often with a smile.", "別 + verb",
      "別鬧了！", "bié nào le", "Quit messing around!")),
];

const words: [LaneType, string, string, string][] = [
  ["cantonese", "實在", "sat6 zoi6", "truly; solid"],
  ["cantonese", "老實", "lou5 sat6", "honest"],
  ["cantonese", "真係", "zan1 hai6", "really"],
  ["cantonese", "認真", "jing6 zan1", "serious"],
  ["cantonese", "埋單", "maai4 daan1", "to get the bill"],
  ["cantonese", "我叫", "ngo5 giu3", "my name is"],
  ["cantonese", "少甜", "siu2 tim4", "less sweet"],
  ["cantonese", "以為", "ji5 wai4", "thought (wrongly)"],
  ["cantonese", "可以", "ho2 ji5", "can, may"],
  ["cantonese", "當然", "dong1 jin4", "of course"],
  ["cantonese", "打算", "daa2 syun3", "to plan"],
  ["cantonese", "好食", "hou2 sik6", "tasty"],
  ["cantonese", "買", "maai5", "to buy"],
  ["cantonese", "賣", "maai6", "to sell"],
  ["cantonese", "湯", "tong1", "soup"],
  ["cantonese", "糖", "tong4", "sugar"],
  ["cantonese", "九", "gau2", "nine"],
  ["cantonese", "夠", "gau3", "enough"],
  ["mandarin", "實在", "shí zài", "truly; solid"],
  ["mandarin", "真的", "zhēn de", "really"],
  ["mandarin", "認真", "rèn zhēn", "serious"],
  ["mandarin", "本來", "běn lái", "originally"],
  ["mandarin", "結帳", "jié zhàng", "to get the bill"],
  ["mandarin", "我叫", "wǒ jiào", "my name is"],
  ["mandarin", "微糖", "wéi táng", "light sugar"],
  ["mandarin", "少糖", "shǎo táng", "less sugar"],
  ["mandarin", "差不多", "chà bu duō", "almost; about the same"],
  ["mandarin", "以為", "yǐ wéi", "thought (wrongly)"],
  ["mandarin", "可以", "kě yǐ", "can, may"],
  ["mandarin", "當然", "dāng rán", "of course"],
  ["mandarin", "打算", "dǎ suàn", "to plan"],
  ["mandarin", "好吃", "hǎo chī", "tasty"],
  ["mandarin", "買", "mǎi", "to buy"],
  ["mandarin", "賣", "mài", "to sell"],
  ["mandarin", "湯", "tāng", "soup"],
  ["mandarin", "糖", "táng", "sugar"],
  ["mandarin", "問", "wèn", "to ask"],
  ["mandarin", "吻", "wěn", "to kiss"],
];

const chars: [string, string][] = [
  ["實", "solid, real"],
  ["真", "true"],
  ["以", "by means of"],
  ["為", "to be; for"],
  ["係", "to be"],
  ["然", "so, like that"],
  ["來", "to come"],
  ["算", "to count"],
  ["好", "good"],
  ["買", "to buy"],
  ["賣", "to sell"],
];

const tonePairs: [LaneType, string, string, string, string][] = [
  ["cantonese", "buy-or-sell-tones", "買", "賣", "buy or sell"],
  ["cantonese", "soup-or-sugar-tones", "湯", "糖", "soup or sugar"],
  ["cantonese", "nine-or-enough-tones", "九", "夠", "nine or enough"],
  ["mandarin", "buy-or-sell-things", "買", "賣", "buy or sell"],
  ["mandarin", "soup-or-sugar-mandarin", "湯", "糖", "soup or sugar"],
  ["mandarin", "ask-or-kiss-mandarin", "問", "吻", "ask or kiss"],
];

const toneShifts: (PatternNote & { id: string; label: string; gloss: string })[] = [
  {
    id: "tone-bridge-4-to-2",
    label: "T4 → T2",
    gloss: "Cantonese tone 4 is usually Mandarin tone 2",
    ...note("A low falling Cantonese word usually rises in Mandarin.", "jyun4 loi4 → yuán lái",
      "原來", "jyun4 loi4 → yuán lái", "so it turns out"),
  },
  {
    id: "tone-bridge-5-6-to-3-4",
    label: "T5/T6 → T3/T4",
    gloss: "Cantonese tones 5 and 6 are usually Mandarin tones 3 and 4, unless the word ends in -p, -t or -k",
    ...note("Buy and sell stay a pair: the rising one dips, the flat one falls.", "maai5 → mǎi, maai6 → mài",
      "買賣", "maai5 maai6 → mǎi mài", "buying and selling"),
  },
];

function build(): Graph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const wordIds = new Map<string, string>();

  const addWord = (lane: LaneType, label: string, reading: string, gloss: string) => {
    const lexKey = lexKeyOf({ lane, word: label, reading });
    wordIds.set(`${lane}:${label}`, `word:${lexKey}`);
    nodes.push({ id: `word:${lexKey}`, kind: "word", lane, label, reading, gloss, lexKey });
  };

  for (const seed of patterns) {
    const { lane, id, label, reading, gloss } = seed;
    nodes.push({ id: `pattern:${id}`, kind: "pattern", lane, label, reading, gloss, patternId: id });
    for (const before of seed.buildsOn ?? []) edges.push({ kind: "builds_on", from: `pattern:${id}`, to: `pattern:${before}` });
    if (!label.includes("…")) {
      addWord(lane, label, reading, gloss);
      edges.push({ kind: "uses_pattern", from: wordIds.get(`${lane}:${label}`)!, to: `pattern:${id}` });
    }
  }
  for (const [lane, label, reading, gloss] of words) addWord(lane, label, reading, gloss);

  for (const [char, gloss] of chars) {
    nodes.push({ id: `char:${char}`, kind: "char", label: char, gloss, char });
    for (const [key, wordId] of wordIds) {
      if (key.slice(key.indexOf(":") + 1).includes(char)) edges.push({ kind: "contains_char", from: wordId, to: `char:${char}` });
    }
  }

  for (const [lane, biteId, first, second, gloss] of tonePairs) {
    const id = `tone_pair:${biteId}`;
    const ends = [first, second].map((label) => wordIds.get(`${lane}:${label}`)!);
    nodes.push({ id, kind: "tone_pair", lane, label: `${first} / ${second}`, gloss, biteId });
    for (const end of ends) edges.push({ kind: "minimal_pair_of", from: id, to: end });
    edges.push({ kind: "minimal_pair_of", from: ends[0], to: ends[1] });
  }
  for (const { id, label, gloss } of toneShifts) {
    nodes.push({ id: `tone_pair:${id}`, kind: "tone_pair", lane: "cantonese", label, gloss, biteId: id });
  }
  return { nodes, edges };
}

export const coreGraph: Graph = build();

export const patternNotes: ReadonlyMap<string, PatternNote> = new Map(
  [
    ...patterns.map((seed) => ({ ...seed, id: `pattern:${seed.id}` })),
    ...toneShifts.map((seed) => ({ ...seed, id: `tone_pair:${seed.id}` })),
  ].map(({ id, how, template, example }) => [id, { how, template, example }]),
);

const bridgePairs: [string, string][] = [
  ["kei4-sat6", "qi2-shi2"],
  ["gan1-zyu6", "ran2-hou4"],
  ["jan1-wai6", "yin1-wei4"],
  ["daan6-hai6", "dan4-shi4"],
  ["hou2-ci5", "hao3-xiang4"],
  ["so2-ji5", "suo3-yi3"],
  ["jyun4-loi4", "yuan2-lai2"],
  ["gong2-zan1", "shuo1-zhen1-de"],
  ["seoi1-jin4", "sui1-ran2"],
  ["jat1-zau6", "yi1-jiu4"],
  ["syun3-laa1", "suan4-le"],
  ["m4-gwaai3-zi1-dak1", "nan2-guai4"],
  ["jan1-wai6-so2-ji5", "yin1-wei4-suo3-yi3"],
  ["bat1-gwo3", "bu2-guo4"],
  ["ding6-hai6", "hai2-shi4"],
  ["m4-zeon2", "bie2"],
];

const wordBridges: [string, string, string, string][] = [
  ["實在", "sat6 zoi6", "實在", "shí zài"],
  ["真係", "zan1 hai6", "真的", "zhēn de"],
  ["認真", "jing6 zan1", "認真", "rèn zhēn"],
  ["埋單", "maai4 daan1", "結帳", "jié zhàng"],
  ["我叫", "ngo5 giu3", "我叫", "wǒ jiào"],
  ["少甜", "siu2 tim4", "少糖", "shǎo táng"],
  ["以為", "ji5 wai4", "以為", "yǐ wéi"],
  ["可以", "ho2 ji5", "可以", "kě yǐ"],
  ["當然", "dong1 jin4", "當然", "dāng rán"],
  ["打算", "daa2 syun3", "打算", "dǎ suàn"],
  ["好食", "hou2 sik6", "好吃", "hǎo chī"],
  ["買", "maai5", "買", "mǎi"],
  ["賣", "maai6", "賣", "mài"],
  ["湯", "tong1", "湯", "tāng"],
  ["糖", "tong4", "糖", "táng"],
];

const byId = new Map(coreGraph.nodes.map((node) => [node.id, node]));

export const bridges: ReadonlyMap<string, string> = new Map(
  [
    ...bridgePairs.map(([canto, mando]) => [`pattern:${canto}`, `pattern:${mando}`]),
    ...wordBridges.map(([canto, cantoReading, mando, mandoReading]) => [
      `word:cantonese:${canto}:${cantoReading}`,
      `word:mandarin:${mando}:${mandoReading}`,
    ]),
    ["pattern:bun2-loi4", "word:mandarin:本來:běn lái"],
    ["pattern:caa1-m4-do1", "word:mandarin:差不多:chà bu duō"],
  ].flatMap(([canto, mando]): [string, string][] => [[canto, mando], [mando, canto]]),
);

export function coreNode(id: string): GraphNode | undefined {
  return byId.get(id);
}

export function spokenNodeIds(lexKeys: readonly string[], patternIds: readonly string[] = [], graph: Graph = coreGraph): string[] {
  const known = graph === coreGraph ? byId : new Map(graph.nodes.map((node) => [node.id, node]));
  const words = lexKeys.map((key) => `word:${key}`).filter((id) => known.has(id));
  return [...new Set([...patternIds.map((id) => `pattern:${id}`), ...words])];
}

export function patternIdsIn(text: string, patternIds: readonly string[], graph: Graph = coreGraph): string[] {
  const wanted = new Set(patternIds.map((id) => `pattern:${id}`));
  const labels = new Map(graph.nodes.flatMap((node) => (wanted.has(node.id) ? [[node.id, node.label] as const] : [])));
  return patternIds.filter((id) =>
    labels.get(`pattern:${id}`)?.split(/…|\.{3}/).every((part) => text.includes(part)) ?? false,
  );
}
