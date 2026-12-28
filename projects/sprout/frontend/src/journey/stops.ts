import type { StarterLanguage } from "../languages";
import type { NodeMastery } from "../../../src/contracts/graph.ts";
import type { JourneyMarks } from "../../../src/contracts/words.ts";
import { coreNode, patternNotes } from "../graph/core";

type Line = [text: string, reading: string, english: string];

interface LaneStop {
  label: string;
  mark: string;
  nodes: string[];
  lines?: Line[];
}

export interface Stop extends Record<StarterLanguage, LaneStop> {
  id: string;
  /** From 1 to 6. Someone who has shown this level with people already knows the stop. */
  level: number;
  title: string;
  blurb: string;
  why: string;
  minutes: number;
}

export interface Chapter extends Record<StarterLanguage, string> {
  title: string;
  stops: Stop[];
}

const pattern = (...ids: string[]) => ids.map((id) => `pattern:${id}`);

export const chapters: readonly Chapter[] = [
  {
    title: "Everyday Glue",
    cantonese: "原來 · 其實 · 所以",
    mandarin: "原來 · 其實 · 所以",
    stops: [
      {
        id: "aha-moments",
        level: 2,
        title: "Aha Moments",
        blurb: "React naturally when something clicks.",
        why: "It is one word, it goes first, and you will hear it in every family story.",
        minutes: 3,
        cantonese: { label: "原來", mark: "原來", nodes: pattern("jyun4-loi4") },
        mandarin: { label: "原來", mark: "原來", nodes: pattern("yuan2-lai2") },
      },
      {
        id: "say-actually",
        level: 2,
        title: "Say “Actually”",
        blurb: "Soften an opinion and add nuance.",
        why: "原來 is what you found out. 其實 is what you let on.",
        minutes: 3,
        cantonese: { label: "其實", mark: "其實", nodes: pattern("kei4-sat6") },
        mandarin: { label: "其實", mark: "其實", nodes: pattern("qi2-shi2") },
      },
      {
        id: "give-reasons",
        level: 3,
        title: "Give Reasons",
        blurb: "Connect the cause to the punchline.",
        why: "Now that you can share an opinion, people will ask you why.",
        minutes: 3,
        cantonese: { label: "因為…所以", mark: "所以", nodes: pattern("jan1-wai6-so2-ji5") },
        mandarin: { label: "因為…所以 · 結果", mark: "所以", nodes: pattern("yin1-wei4-suo3-yi3", "jie2-guo3") },
      },
      {
        id: "push-back-gently",
        level: 3,
        title: "Push Back Gently",
        blurb: "Win a friendly debate.",
        why: "It bends the same two-part shape as 因為…所以 the other way.",
        minutes: 3,
        cantonese: { label: "雖然…但係 · 不過", mark: "不過", nodes: pattern("seoi1-jin4-daan6-hai6", "bat1-gwo3") },
        mandarin: { label: "雖然 · 不過", mark: "不過", nodes: pattern("sui1-ran2", "bu2-guo4") },
      },
    ],
  },
  {
    title: "Real Talk",
    cantonese: "好似 · 一…就… · 差唔多",
    mandarin: "好像 · 一…就… · 差不多",
    stops: [
      {
        id: "compare-anything",
        level: 3,
        title: "Compare Anything",
        blurb: "Paint a vivid picture.",
        why: "Your sentences hold together now. This makes them fun to listen to.",
        minutes: 3,
        cantonese: { label: "好似…噉", mark: "好似", nodes: pattern("hou2-ci5-gam2") },
        mandarin: {
          label: "好像",
          mark: "好像",
          nodes: pattern("hao3-xiang4"),
          lines: [["他睡得好像小豬一樣。", "tā shuì de hǎo xiàng xiǎo zhū yí yàng", "They're sleeping like a little piglet."]],
        },
      },
      {
        id: "instant-reactions",
        level: 3,
        title: "Instant Reactions",
        blurb: "Say what happens right after.",
        why: "Two small words turn any two actions into a story.",
        minutes: 3,
        cantonese: { label: "一…就…", mark: "一…就", nodes: pattern("jat1-zau6") },
        mandarin: { label: "一…就…", mark: "一…就", nodes: pattern("yi1-jiu4") },
      },
      {
        id: "close-enough",
        level: 2,
        title: "Almost & Close Enough",
        blurb: "Stall, estimate and round off.",
        why: "It answers “are you ready yet?”, which you will be asked today.",
        minutes: 2,
        cantonese: { label: "差唔多", mark: "差唔多", nodes: pattern("caa1-m4-do1") },
        mandarin: {
          label: "差不多",
          mark: "差不多",
          nodes: ["word:mandarin:差不多:chà bu duō"],
          lines: [["差不多好了。", "chà bu duō hǎo le", "Almost ready."]],
        },
      },
      {
        id: "let-it-go",
        level: 2,
        title: "Let It Go",
        blurb: "Shrug things off naturally.",
        why: "Every debate you can start now needs a graceful way out.",
        minutes: 2,
        cantonese: { label: "算啦", mark: "算啦", nodes: pattern("syun3-laa1") },
        mandarin: { label: "反正 · 算了", mark: "反正", nodes: pattern("fan3-zheng4", "suan4-le") },
      },
    ],
  },
  {
    title: "Out & About",
    cantonese: "我叫 · 埋單 · 唔准",
    mandarin: "我叫 · 結帳 · 別",
    stops: [
      {
        id: "meet-someone",
        level: 1,
        title: "Meet Someone",
        blurb: "Your name, a greeting, where your family is from.",
        why: "You have the glue. Time to use it with someone new.",
        minutes: 3,
        cantonese: {
          label: "我叫",
          mark: "我叫",
          nodes: ["word:cantonese:我叫:ngo5 giu3"],
          lines: [
            ["你好，我叫阿明。", "nei5 hou2 ngo5 giu3 aa3 ming4", "Hi, I'm Ah Ming."],
            ["我屋企人係香港人。", "ngo5 uk1 kei2 jan4 hai6 hoeng1 gong2 jan4", "My family is from Hong Kong."],
            ["好開心識到你。", "hou2 hoi1 sam1 sik1 dou2 nei5", "Really happy to meet you."],
          ],
        },
        mandarin: {
          label: "我叫",
          mark: "我叫",
          nodes: ["word:mandarin:我叫:wǒ jiào"],
          lines: [
            ["你好，我叫小明。", "nǐ hǎo wǒ jiào xiǎo míng", "Hi, I'm Xiao Ming."],
            ["我爸媽是台灣人。", "wǒ bà mā shì tái wān rén", "My parents are from Taiwan."],
            ["很高興認識你。", "hěn gāo xìng rèn shì nǐ", "Nice to meet you."],
          ],
        },
      },
      {
        id: "order-tea-and-food",
        level: 2,
        title: "Order Tea & Food",
        blurb: "Choose, customize and get the bill.",
        why: "New friends get hungry. This covers the whole meal.",
        minutes: 3,
        cantonese: {
          label: "定係 · 少甜 · 埋單",
          mark: "埋單",
          nodes: [...pattern("ding6-hai6"), "word:cantonese:少甜:siu2 tim4", "word:cantonese:埋單:maai4 daan1"],
          lines: [
            ["凍檸茶少甜，唔該。", "dung3 ning4 caa4 siu2 tim4 m4 goi1", "Iced lemon tea, less sweet, please."],
            ["唔該，埋單！", "m4 goi1 maai4 daan1", "The bill, please!"],
          ],
        },
        mandarin: {
          label: "還是 · 微糖 · 結帳",
          mark: "結帳",
          nodes: [...pattern("hai2-shi4"), "word:mandarin:微糖:wéi táng", "word:mandarin:結帳:jié zhàng"],
          lines: [
            ["珍珠奶茶微糖去冰，謝謝。", "zhēn zhū nǎi chá wéi táng qù bīng xiè xie", "Bubble tea, light sugar, no ice, thanks."],
            ["不好意思，我要結帳。", "bù hǎo yì si wǒ yào jié zhàng", "Excuse me, I'd like the bill."],
          ],
        },
      },
      {
        id: "house-rules",
        level: 2,
        title: "House Rules",
        blurb: "Playful family banter.",
        why: "Teasing is how family says hello. Start with the rules.",
        minutes: 2,
        cantonese: { label: "唔准", mark: "唔准", nodes: pattern("m4-zeon2") },
        mandarin: {
          label: "別",
          mark: "別",
          nodes: pattern("bie2"),
          lines: [["別吵，我在睡覺。", "bié chǎo wǒ zài shuì jiào", "Keep it down, I'm sleeping."]],
        },
      },
      {
        id: "family-catch-up",
        level: 4,
        title: "Family Catch-Up",
        blurb: "Compliments and stories.",
        why: "It uses everything so far: a surprise, a reason and a kind word.",
        minutes: 3,
        cantonese: {
          label: "唔怪之得",
          mark: "唔怪之得",
          nodes: pattern("m4-gwaai3-zi1-dak1"),
          lines: [["你煮嘢好好食。", "nei5 zyu2 je5 hou2 hou2 sik6", "Your cooking is delicious."]],
        },
        mandarin: {
          label: "難怪",
          mark: "難怪",
          nodes: pattern("nan2-guai4"),
          lines: [["你煮的菜好好吃。", "nǐ zhǔ de cài hǎo hǎo chī", "Your cooking is delicious."]],
        },
      },
    ],
  },
];

export const stops: readonly Stop[] = chapters.flatMap((chapter) => chapter.stops);

export interface Phrase {
  text: string;
  reading: string;
  english: string;
  nodes: string[];
}

export function phrasesOf(stop: Stop, lane: StarterLanguage): Phrase[] {
  const { nodes, lines = [] } = stop[lane];
  const examples = nodes.flatMap((id): Line[] => {
    const example = patternNotes.get(id)?.example;
    return example ? [[example.text, example.reading, example.english]] : [];
  });
  return [...examples, ...lines].map(([text, reading, english]) => ({
    text,
    reading,
    english,
    nodes: nodes.filter((id) => coreNode(id)?.label.split("…").every((part) => text.includes(part))),
  }));
}

/** `known` is the learner's own mark. `assumed` comes from the starting check: it can be played, and is never counted as done. */
export type StopState = "done" | "known" | "skipped" | "assumed" | "active" | "upcoming";

export interface StopProgress {
  stop: Stop;
  number: number;
  state: StopState;
  spoken: number;
  total: number;
  share: number;
}

export const markKey = (stop: Stop, lane: StarterLanguage) => `${lane}-${stop.id}`;

/** `shown` is the highest level the learner has shown with people, or null when nobody has checked. */
export function journeyOf(
  lane: StarterLanguage,
  marks: JourneyMarks,
  masteryOf: (id: string) => NodeMastery,
  shown: number | null = null,
): StopProgress[] {
  const entries = stops.map((stop, index): StopProgress => {
    const levels = stop[lane].nodes.map(masteryOf);
    const total = levels.length;
    const spoken = levels.filter((level) => level >= 2).length;
    const share = levels.reduce<number>((sum, level) => sum + Math.min(level, 2), 0) / (total * 2);
    const settled = spoken === total ? "done" : marks[markKey(stop, lane)];
    // A stop the learner has begun is theirs to finish.
    const state: StopState = settled ?? (shown !== null && share === 0 && stop.level <= shown ? "assumed" : "upcoming");
    return { stop, number: index + 1, state, spoken, total, share: state === "known" ? 1 : share };
  });
  const open = entries.filter(({ state }) => state === "assumed");
  const hardest = Math.max(...open.map(({ stop }) => stop.level));
  const start = entries.find(({ state }) => state === "upcoming") ?? open.find(({ stop }) => stop.level === hardest);
  return entries.map((entry) => (entry === start ? { ...entry, state: "active" } : entry));
}
