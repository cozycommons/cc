import type { StoryCard, StoryLane, TaughtWord } from "./types";

const word = (text: string, reading: string): TaughtWord => ({ text, reading });

/** Every story without its scenes, so Home can pick one before it loads the drawings. In the order of the lesson script. */
export const stories: readonly StoryCard[] = [
  {
    id: "one-word",
    number: 1,
    level: 1,
    title: "The Man With One Word",
    hook: "One word gets him through a whole day in Hong Kong.",
    lanes: ["cantonese"],
    audience: "adult",
    minutes: 6,
    cover: "m-bow",
    words: { cantonese: [word("唔該", "m4 goi1"), word("多謝", "do1 ze6")] },
  },
  {
    id: "captain-obvious",
    number: 2,
    level: 1,
    title: "Captain Obvious Says Hello",
    hook: "Say hello by telling people what they are plainly doing.",
    lanes: ["cantonese", "mandarin"],
    audience: "adult",
    minutes: 6,
    cover: "n-toilet",
    words: {
      cantonese: [word("返工", "faan1 gung1"), word("買餸", "maai5 sung3"), word("放學", "fong3 hok6"), word("落雨", "lok6 jyu5")],
      mandarin: [word("上班", "shàng bān"), word("買菜", "mǎi cài"), word("放學", "fàng xué"), word("下雨", "xià yǔ")],
    },
  },
  {
    id: "phone-hiding",
    number: 3,
    level: 1,
    title: "The Phone Is Hiding",
    hook: "Hide and seek with a phone that gives itself away.",
    lanes: ["cantonese"],
    audience: "child",
    minutes: 5,
    cover: "p-wave",
    words: { cantonese: [word("邊", "bin1"), word("黑", "hak1"), word("臭", "cau3"), word("凍", "dung3")] },
  },
  {
    id: "dad-is-wrong",
    number: 4,
    level: 1,
    title: "Your Dad Is Wrong",
    hook: "Your child tells you off in Mandarin, and is right every time.",
    lanes: ["mandarin"],
    audience: "child",
    minutes: 5,
    cover: "d-shoe",
    words: { mandarin: [word("鼻子", "bí zi"), word("耳朵", "ěr duǒ"), word("腳", "jiǎo"), word("嘴巴", "zuǐ bā"), word("鞋子", "xié zi")] },
  },
  {
    id: "two-words",
    number: 5,
    level: 1,
    title: "Two Words Beat the Shop",
    hook: "Five questions in fifteen seconds. You need two words.",
    lanes: ["mandarin"],
    audience: "adult",
    minutes: 6,
    cover: "s-barrage",
    words: { mandarin: [word("要", "yào"), word("不用", "bú yòng"), word("謝謝", "xiè xie"), word("沒有", "méi yǒu")] },
  },
  {
    id: "waiter",
    number: 7,
    level: 2,
    title: "The Waiter Who Hears Exactly What You Say",
    hook: "Ask for dumplings with the wrong tune and he brings a pillow.",
    lanes: ["mandarin"],
    audience: "adult",
    minutes: 7,
    cover: "w-pillow",
    words: {
      mandarin: [word("水餃", "shuǐ jiǎo"), word("睡覺", "shuì jiào"), word("湯", "tāng"), word("糖", "táng"), word("問", "wèn"), word("吻", "wěn")],
    },
    tonePairs: ["soup-or-sugar-mandarin", "ask-or-kiss-mandarin"],
  },
];

export function cardOf(id: string): StoryCard {
  const card = stories.find((entry) => entry.id === id);
  if (!card) throw new Error(`No story called ${id}`);
  return card;
}

/** The stories in one language. A child's stories come first for a child, and last for a grown-up. */
export function storiesFor(lane: StoryLane, kids: boolean): StoryCard[] {
  const first = ({ audience }: StoryCard) => ((audience === "child") === kids ? 0 : 1);
  return stories
    .filter(({ lanes }) => lanes.includes(lane))
    .sort((a, b) => a.level - b.level || first(a) - first(b) || a.number - b.number);
}

export const storyKey = ({ id }: Pick<StoryCard, "id">, lane: StoryLane) => `${lane}-${id}`;
