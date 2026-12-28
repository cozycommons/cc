import { linesOf } from "../lines";
import type { Beat, Choice, Lesson, Line, Story } from "../types";
import type { SceneId } from "../art/Picture";

const line = linesOf("dad-is-wrong");
const nose = line("nose", "這是鼻子。", "zhè shì bízi", "This is my nose.");
const notSo = line("not-so", "不是啦！", "bú shì la", "No it isn't!");
const ear = line("ear", "是耳朵！", "shì ěrduǒ", "It's your ear!");
const hand = line("hand", "這是手。", "zhè shì shǒu", "This is my hand.");
const foot = line("foot", "是腳！", "shì jiǎo", "It's your foot!");
const eye = line("eye", "這是眼睛。", "zhè shì yǎnjīng", "This is my eye.");
const mouth = line("mouth", "是嘴巴！", "shì zuǐbā", "It's your mouth!");
const hat = line("hat", "這是帽子。", "zhè shì màozi", "This is a hat.");
const shoe = line("shoe", "是鞋子！", "shì xiézi", "It's a shoe!");
const soItIs = line("so-it-is", "喔，對喔！", "ō, duì o", "Oh, so it is!");
const right = line("right", "對！", "duì", "Right!");
const tonight = line("tonight", "這是鞋子。", "zhè shì xiézi", "This is a shoe.");

const parts = {
  ear: { id: "ear", picture: "t-ear", name: "Ear" },
  nose: { id: "nose", picture: "t-nose", name: "Nose" },
  hand: { id: "hand", picture: "t-hand", name: "Hand" },
  foot: { id: "foot", picture: "t-foot", name: "Foot" },
  eye: { id: "eye", picture: "t-eye", name: "Eye" },
  mouth: { id: "mouth", picture: "t-mouth", name: "Mouth" },
  cap: { id: "cap", picture: "t-cap", name: "Hat" },
  shoe: { id: "shoe", picture: "t-shoe", name: "Shoe" },
} satisfies Record<string, Choice>;
type Part = keyof typeof parts;

/** Dad points at one thing and calls it another. The child picks what it really is, then says so. */
const round = (truth: Part, scene: SceneId, claim: Line, answer: Line, others: Part[]): Beat[] => [
  {
    id: `what-${truth}`,
    kind: "guess",
    picture: scene,
    ask: "What is it really?",
    line: claim,
    choices: [truth, ...others].map((id) => ({ ...parts[id], right: id === truth })).sort((a, b) => a.id.localeCompare(b.id)),
    then: { picture: scene, line: claim },
  },
  { id: `say-${truth}`, kind: "say", picture: scene, ask: "Tell him!", cue: claim, line: answer, then: { picture: "d-caught" } },
];

const story: Story = {
  beats: [
    { id: "whisper", kind: "show", picture: "d-whisper", note: "The phone tells Dad what to get wrong." },
    ...round("ear", "d-ear", nose, ear, ["nose", "foot", "mouth"]).slice(0, 1),
    { id: "no", kind: "say", picture: "d-ear", ask: "Shout it!", cue: nose, line: notSo, then: { picture: "d-caught" } },
    { id: "say-ear", kind: "say", picture: "d-caught", ask: "Now tell him.", line: ear, then: { picture: "d-gives-in", line: soItIs } },
    ...round("foot", "d-foot", hand, foot, ["hand", "ear", "eye"]),
    ...round("mouth", "d-mouth", eye, mouth, ["eye", "nose", "hand"]),
    ...round("shoe", "d-shoe", hat, shoe, ["cap", "foot", "ear"]),
    { id: "gives-in", kind: "show", meaning: true, picture: "d-gives-in", lines: [soItIs] },
    {
      id: "is-right",
      kind: "guess",
      picture: "d-nose",
      ask: "And this time?",
      line: nose,
      choices: [
        { id: "wrong", picture: "t-wrong", name: "Wrong again" },
        { id: "right", picture: "t-right", name: "He is right", right: true },
      ],
      then: { picture: "d-right", line: nose },
    },
    { id: "say-right", kind: "say", picture: "d-right", cue: nose, line: right, then: { picture: "d-right" } },
    { id: "swap", kind: "show", picture: "d-kid-wrong", note: "Swap. Now you are wrong." },
    { id: "say-hat", kind: "say", picture: "d-kid-wrong", ask: "Point at the shoe.", line: hat, then: { picture: "d-kid-wrong", line: notSo } },
  ],
  tonight: { picture: "d-spoon", lines: [tonight], ask: "Hold up a spoon at dinner. Wait." },
  reply: [
    { id: "said", picture: "t-said-back", name: "They said no", line: notSo, note: "They played." },
    { id: "laughed", picture: "t-laughed", name: "They laughed", note: "Being wrong is the job." },
    { id: "puzzled", picture: "t-puzzled", name: "They looked puzzled", note: "Keep a straight face and wait longer." },
    { id: "later", picture: "t-not-yet", name: "Not yet", note: "At dinner, then.", later: true },
  ],
};

export const dadIsWrong: Lesson = {
  id: "dad-is-wrong",
  number: 4,
  level: 1,
  title: "Your Dad Is Wrong",
  hook: "Your child tells you off in Mandarin, and is right every time.",
  lanes: ["mandarin"],
  audience: "child",
  minutes: 5,
  cover: "d-shoe",
  story: () => story,
};
