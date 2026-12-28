import { linesOf } from "../lines";
import type { Beat, Lesson, Line, Story } from "../types";
import type { SceneId } from "../art/Picture";

const line = linesOf("two-words");
const welcome = line("welcome", "歡迎光臨！", "huānyíng guānglín", "Welcome!");
const heat = line("heat", "要加熱嗎？", "yào jiārè ma", "Want it heated?");
const yesPlease = line("yes-please", "要，謝謝。", "yào, xièxie", "Yes please.");
const bag = line("bag", "要袋子嗎？", "yào dàizi ma", "Need a bag?");
const noThanks = line("no-thanks", "不用，謝謝。", "búyòng, xièxie", "No thanks.");
const member = line("member", "有會員嗎？", "yǒu huìyuán ma", "Are you a member?");
const none = line("none", "沒有。", "méiyǒu", "No.");
const code = line("code", "有載具嗎？", "yǒu zǎijù ma", "Do you have a barcode or card for your e-receipt?");
const total = line("total", "一共七十五塊。", "yígòng qīshíwǔ kuài", "That's 75 dollars.");
const trap = line("trap", "冰淇淋要加熱嗎？", "bīngqílín yào jiārè ma", "Want the ice cream heated?");
const noNeed = line("no-need", "不用！", "búyòng", "No need!");
const want = line("want", "要", "yào", "want");
const have = line("have", "有", "yǒu", "have");
const iHave = line("i-have", "有", "yǒu", "yes");
const tonightNo = line("tonight-no", "不用，謝謝。", "búyòng, xièxie", "No need, thanks.");

const firstSound = (id: string, picture: SceneId, asked: Line, starts: "want" | "have"): Beat => ({
  id: `first-${id}`,
  kind: "guess",
  picture,
  ask: "Which one starts it?",
  line: asked,
  choices: [
    { id: "want", word: want, name: "Starts with yào", right: starts === "want" },
    { id: "have", word: have, name: "Starts with yǒu", right: starts === "have" },
  ],
  then: { picture, line: asked },
});

const story: Story = {
  beats: [
    { id: "barrage", kind: "show", picture: "s-barrage", lines: [welcome, heat, bag, member, code], fast: true, note: "Catch anything? Good." },
    {
      id: "welcome",
      kind: "guess",
      picture: "s-welcome",
      ask: "What do you say back?",
      line: welcome,
      choices: [
        { id: "bow", picture: "t-bow", name: "Bow" },
        { id: "nothing", picture: "t-silent", name: "Nothing", right: true },
        { id: "wave", picture: "t-wave", name: "Hello" },
      ],
      then: { picture: "s-welcome", line: welcome, note: "Nobody replies." },
    },
    {
      id: "tune",
      kind: "tune",
      picture: "s-fine",
      ask: "Catch only the first sound.",
      tunes: [
        { line: want, picture: "t-chop", move: "It falls", marks: [0] },
        { line: have, picture: "t-hum", move: "It stays low", marks: [0] },
      ],
    },
    firstSound("heat", "s-heat", heat, "want"),
    firstSound("member", "s-member", member, "have"),
    firstSound("code", "s-code", code, "have"),
    { id: "till", kind: "show", picture: "s-fine", note: "The till again. Your answer decides what you get." },
    {
      id: "heat",
      kind: "reply",
      picture: "s-heat",
      cue: heat,
      choices: [
        { id: "yes", picture: "t-hot-lunch", name: "Hot lunch", line: yesPlease, then: { picture: "s-got-hot" }, keeps: "hot-lunch" },
        { id: "no", picture: "t-cold-lunch", name: "Cold lunch", line: noThanks, then: { picture: "s-got-cold" }, keeps: "cold-lunch" },
      ],
    },
    {
      id: "bag",
      kind: "reply",
      picture: "s-bag",
      cue: bag,
      choices: [
        { id: "yes", picture: "t-bag", name: "A bag", line: yesPlease, then: { picture: "s-got-bag" }, keeps: "bag" },
        { id: "no", picture: "t-no-bag", name: "Carry it", line: noThanks, then: { picture: "s-no-bag" } },
      ],
    },
    {
      id: "member",
      kind: "reply",
      picture: "s-member",
      cue: member,
      choices: [
        { id: "yes", picture: "t-card", name: "A member card", line: iHave, then: { picture: "s-member-wait", note: "He waits for a card you do not have." }, again: true },
        { id: "no", picture: "t-empty-hands", name: "No card", line: none, then: { picture: "s-fine" } },
      ],
    },
    {
      id: "code",
      kind: "reply",
      picture: "s-code",
      cue: code,
      choices: [
        { id: "yes", picture: "t-phone-code", name: "A phone code", line: iHave, then: { picture: "s-member-wait", note: "He waits for a code you do not have." }, again: true },
        { id: "no", picture: "t-empty-hands", name: "No code", line: none, then: { picture: "s-fine" } },
      ],
    },
    { id: "pay", kind: "show", meaning: true, picture: "s-pay", lines: [total] },
    {
      id: "trap",
      kind: "reply",
      picture: "s-icecream",
      cue: trap,
      ask: "Quick. What do you say?",
      choices: [
        { id: "yes", name: "Hot ice cream", line: yesPlease, then: { picture: "s-melted" }, keeps: "melted" },
        { id: "no", name: "Ice cream", line: noNeed, then: { picture: "s-icecream-ok" }, keeps: "icecream" },
      ],
    },
  ],
  shelf: {
    kind: "bag",
    name: "You left with",
    items: [
      { id: "hot-lunch", picture: "t-hot-lunch", name: "Hot lunch" },
      { id: "cold-lunch", picture: "t-cold-lunch", name: "Cold lunch" },
      { id: "bag", picture: "t-bag", name: "A bag" },
      { id: "icecream", picture: "t-icecream", name: "Ice cream" },
      { id: "melted", picture: "t-melted", name: "Hot ice cream" },
    ],
  },
  tonight: { picture: "s-got-bag", lines: [tonightNo, yesPlease], ask: "When anyone offers you anything." },
  reply: [
    { id: "said", picture: "t-said-back", name: "It worked", note: "Two words did the job." },
    { id: "laughed", picture: "t-laughed", name: "They laughed", note: "Still counts. Say it again." },
    { id: "puzzled", picture: "t-puzzled", name: "They looked puzzled", note: "Let yào fall. Keep it short." },
    { id: "later", picture: "t-not-yet", name: "Not yet", note: "Next offer, then.", later: true },
  ],
};

export const twoWords: Lesson = {
  id: "two-words",
  number: 5,
  level: 1,
  title: "Two Words Beat the Shop",
  hook: "Five questions in fifteen seconds. You need two words.",
  lanes: ["mandarin"],
  audience: "adult",
  minutes: 6,
  cover: "s-barrage",
  story: () => story,
};
