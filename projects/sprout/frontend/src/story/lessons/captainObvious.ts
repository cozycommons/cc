import { linesOf } from "../lines";
import type { Beat, Choice, Lesson, Story, StoryLane } from "../types";

const line = linesOf("captain-obvious");
const lines = {
  cantonese: {
    work: line("work", "返工呀？", "faan1 gung1 aa4", "Off to work?"),
    shop: line("shop", "買餸呀？", "maai5 sung3 aa4", "Been grocery shopping?"),
    school: line("school", "放學呀？", "fong3 hok6 aa4", "School's out?"),
    rain: line("rain", "落雨呀？", "lok6 jyu5 aa4", "Raining, is it?"),
    toilet: line("toilet", "買馬桶呀？", "maai5 maa5 tung2 aa4", "Bought a toilet?"),
    yep: line("yep", "係啊。", "hai6 aa3", "Yep."),
    out: line("out", "出街呀？", "ceot1 gaai1 aa4", "Going out?"),
    cooking: line("cooking", "煮飯呀？", "zyu2 faan6 aa4", "Cooking, are you?"),
  },
  mandarin: {
    work: line("work", "上班喔？", "shàngbān o", "Off to work?"),
    shop: line("shop", "買菜喔？", "mǎi cài o", "Been grocery shopping?"),
    school: line("school", "放學啦？", "fàngxué la", "School's out?"),
    rain: line("rain", "下雨喔？", "xiàyǔ o", "Raining, is it?"),
    toilet: line("toilet", "買馬桶喔？", "mǎi mǎtǒng o", "Bought a toilet?"),
    yep: line("yep", "對啊。", "duì a", "Yep."),
    out: line("out", "出門喔？", "chūmén o", "Going out?"),
    cooking: line("cooking", "煮飯喔？", "zhǔ fàn o", "Cooking, are you?"),
  },
} satisfies Record<StoryLane, Record<string, ReturnType<typeof line>>>;

const ending: Record<StoryLane, { ask: string; move: string; fix: string }> = {
  cantonese: { ask: "Let the end sink.", move: "Palm down on the last word", fix: "It went up at the end. Let it sink." },
  mandarin: { ask: "Keep the end short and light.", move: "Palm down, a light tap", fix: "It went up at the end. Keep it light." },
};

const faces = {
  suit: { id: "suit", picture: "t-suit", name: "The one in a suit" },
  veg: { id: "veg", picture: "t-veg", name: "The one with shopping" },
  kid: { id: "kid", picture: "t-kid", name: "The one with a school bag" },
  wet: { id: "wet", picture: "t-wet", name: "The one who is soaked" },
} satisfies Record<string, Choice>;
type Who = keyof typeof faces;

function story(lane: StoryLane): Story {
  const say = lines[lane];
  const passer = (who: Who, what: keyof typeof say, others: [Who, Who]): Beat[] => [
    {
      id: `who-${who}`,
      kind: "guess",
      picture: "n-you",
      ask: "Who do you say it to?",
      line: say[what],
      choices: [who, ...others].map((id) => ({ ...faces[id], right: id === who })).sort((a, b) => a.id.localeCompare(b.id)),
      then: { picture: `n-${who}`, line: say[what] },
    },
    {
      id: `say-${who}`,
      kind: "say",
      picture: `n-${who}`,
      ask: "Say it before they pass.",
      line: say[what],
      then: { picture: `n-${who}-yep`, line: say.yep },
      rising: { picture: `n-${who}-puzzled`, note: ending[lane].fix },
    },
  ];
  return {
    beats: [
      { id: "two", kind: "show", picture: "n-two", lines: [say.shop, say.yep] },
      {
        id: "vote",
        kind: "guess",
        picture: "n-two-yep",
        ask: "Rude, nosy or friendly?",
        vote: true,
        choices: [
          { id: "nosy", picture: "t-nosy", name: "Nosy" },
          { id: "friendly", picture: "t-friendly", name: "Friendly", right: true },
          { id: "rude", picture: "t-rude", name: "Rude" },
        ],
        then: { picture: "n-two-yep", line: say.shop, note: "Friendly. It is how neighbours say hello." },
      },
      ...passer("suit", "work", ["veg", "kid"]),
      ...passer("veg", "shop", ["wet", "suit"]),
      {
        id: "tune",
        kind: "tune",
        picture: "n-you",
        ask: ending[lane].ask,
        tunes: [{ line: say.work, picture: "t-palm-down", move: ending[lane].move, marks: [2] }],
      },
      ...passer("kid", "school", ["suit", "wet"]),
      ...passer("wet", "rain", ["veg", "kid"]),
      {
        id: "say-toilet",
        kind: "say",
        picture: "n-toilet",
        ask: "Go on. Say what you see.",
        line: say.toilet,
        then: { picture: "n-toilet-yep", line: say.yep },
        rising: { picture: "n-toilet-puzzled", note: ending[lane].fix },
      },
      { id: "sofa", kind: "show", picture: "n-sofa", lines: [say.out], note: "Now they notice you." },
      {
        id: "answer",
        kind: "guess",
        picture: "n-sofa",
        ask: "What do you answer?",
        line: say.out,
        choices: [
          { id: "explain", picture: "t-explain", name: "Explain the sofa", then: { picture: "n-sofa-explain", note: "Too much." } },
          { id: "yep", picture: "t-yep", name: "Yep", right: true },
        ],
        then: { picture: "n-sofa-yep", line: say.yep },
      },
      { id: "say-yep", kind: "say", picture: "n-sofa", cue: say.out, line: say.yep, then: { picture: "n-sofa-yep" } },
    ],
    tonight: { picture: "n-cooking", lines: [say.cooking], ask: "Catch someone at home in the act." },
    reply: [
      { id: "said", picture: "t-said-back", name: "They said yep", line: say.yep, note: "That was a whole conversation." },
      { id: "laughed", picture: "t-laughed", name: "They laughed", note: "Friendly enough. Do it again." },
      { id: "puzzled", picture: "t-puzzled", name: "They looked puzzled", note: ending[lane].ask },
      { id: "later", picture: "t-not-yet", name: "Not yet", note: "Tonight, then.", later: true },
    ],
  };
}

export const captainObvious: Lesson = {
  id: "captain-obvious",
  number: 2,
  level: 1,
  title: "Captain Obvious Says Hello",
  hook: "Say hello by telling people what they are plainly doing.",
  lanes: ["cantonese", "mandarin"],
  audience: "adult",
  minutes: 6,
  cover: "n-toilet",
  story,
};
