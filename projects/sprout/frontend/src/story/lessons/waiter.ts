import { linesOf } from "../lines";
import type { Dish, Lesson, Story } from "../types";

const line = linesOf("waiter");
const greet = line("greet", "您好，請問要點什麼？", "nín hǎo, qǐngwèn yào diǎn shénme", "Hello, what would you like?");
const dumplings = line("dumplings", "我要水餃。", "wǒ yào shuǐjiǎo", "I'd like dumplings.");
const sleep = line("sleep", "我要睡覺。", "wǒ yào shuìjiào", "I want to sleep.");
const yourPillow = line("your-pillow", "好的，這是您的枕頭。", "hǎo de, zhè shì nín de zhěntou", "Certainly, here is your pillow.");
const soup = line("soup", "我要湯。", "wǒ yào tāng", "I'd like soup.");
const sugar = line("sugar", "我要糖。", "wǒ yào táng", "I'd like sugar.");
const yourSugar = line("your-sugar", "這是您的糖。", "zhè shì nín de táng", "Here is your sugar.");
const ask = line("ask", "我想問你。", "wǒ xiǎng wèn nǐ", "I'd like to ask you something.");
const kiss = line("kiss", "我想吻你。", "wǒ xiǎng wěn nǐ", "I'd like to kiss you.");
const huh = line("huh", "蛤？", "há", "Huh?");
const feelLike = line("feel-like", "我想吃水餃。", "wǒ xiǎng chī shuǐjiǎo", "I feel like dumplings.");
const wantSleep = line("want-sleep", "我想睡覺。", "wǒ xiǎng shuìjiào", "I want to sleep.");

const dish = {
  dumplings: { id: "dumplings", picture: "t-dumplings", name: "Dumplings", line: dumplings, then: { picture: "w-dumplings" }, said: [2, 3] },
  pillow: { id: "pillow", picture: "t-pillow", name: "A pillow", line: sleep, then: { picture: "w-pillow", line: yourPillow } },
  soup: { id: "soup", picture: "t-soup", name: "Soup", line: soup, then: { picture: "w-soup" } },
  sugar: { id: "sugar", picture: "t-sugar", name: "Sugar", line: sugar, then: { picture: "w-sugar", line: yourSugar } },
  question: { id: "question", picture: "t-ask", name: "A question", line: ask, then: { picture: "w-listen" } },
  pause: { id: "pause", picture: "t-pause", name: "A very long pause", line: kiss, then: { picture: "w-pause", line: huh }, said: [2] },
} satisfies Record<string, Dish>;

const pairs = [
  [dish.dumplings, dish.pillow],
  [dish.soup, dish.sugar],
  [dish.question, dish.pause],
] as const;

const story: Story = {
  beats: [
    { id: "greet", kind: "show", meaning: true, picture: "w-greet", lines: [greet], note: "He brings exactly what you say." },
    { id: "first", kind: "order", picture: "w-wait", ask: "Order dumplings.", want: "dumplings", dishes: pairs[0] },
    {
      id: "tune",
      kind: "tune",
      picture: "w-wait",
      ask: "Same sounds. A different tune.",
      tunes: [
        { line: dumplings, picture: "t-lift-lay", move: "Lift, then lay it down", marks: [2, 3], said: [2, 3] },
        { line: sleep, picture: "t-chop", move: "Chop twice", marks: [2, 3] },
      ],
    },
    { id: "again", kind: "order", picture: "w-wait", ask: "Dumplings again.", want: "dumplings", dishes: pairs[0], help: true },
    {
      id: "hear-soup",
      kind: "guess",
      picture: "w-wait",
      ask: "What will he bring?",
      line: soup,
      choices: [
        { id: "sugar", picture: "t-sugar", name: "Sugar" },
        { id: "soup", picture: "t-soup", name: "Soup", right: true },
      ],
      then: { picture: "w-soup", line: soup, note: "High and flat is soup. Rising is sugar." },
    },
    { id: "soup", kind: "order", picture: "w-wait", ask: "Order soup.", want: "soup", dishes: pairs[1], help: true },
    { id: "question", kind: "order", picture: "w-wait", ask: "Ask him something. Do not kiss him.", want: "question", dishes: pairs[2], help: true },
    { id: "collect", kind: "collect", picture: "w-wait", ask: "Now get the wrong ones on purpose.", pairs },
  ],
  shelf: {
    kind: "collect",
    name: "Brought to your table",
    items: pairs.flat().map(({ id, picture, name }) => ({ id, picture, name })),
  },
  tonight: { picture: "w-pillow", lines: [feelLike, wantSleep], ask: "Say both. See if they catch the difference." },
  reply: [
    { id: "said", picture: "t-said-back", name: "They caught it", note: "Your tunes are landing." },
    { id: "laughed", picture: "t-laughed", name: "They laughed", note: "Somebody got a pillow." },
    { id: "puzzled", picture: "t-puzzled", name: "They looked puzzled", note: "Lift and lay for dumplings. Chop twice for sleep." },
    { id: "later", picture: "t-not-yet", name: "Not yet", note: "Tonight, then.", later: true },
  ],
};

export const waiter: Lesson = {
  id: "waiter",
  number: 7,
  level: 2,
  title: "The Waiter Who Hears Exactly What You Say",
  hook: "Ask for dumplings with the wrong tune and he brings a pillow.",
  lanes: ["mandarin"],
  audience: "adult",
  minutes: 7,
  cover: "w-pillow",
  story: () => story,
};
