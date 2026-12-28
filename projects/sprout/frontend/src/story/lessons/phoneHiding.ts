import { linesOf } from "../lines";
import type { Choice, Lesson, Story } from "../types";

const line = linesOf("phone-hiding");
const where = line("where", "你喺邊啊？", "nei5 hai2 bin1 aa3", "Where are you?");
const here = line("here", "我喺度啊！", "ngo5 hai2 dou6 aa3", "I'm here!");
const dark = line("dark", "好黑啊！", "hou2 hak1 aa3", "It's so dark!");
const stinks = line("stinks", "好臭啊！", "hou2 cau3 aa3", "It stinks!");
const cold = line("cold", "好凍啊！", "hou2 dung3 aa3", "It's so cold!");
const isItHere = line("is-it-here", "喺唔喺呢度啊？", "hai2 m4 hai2 ni1 dou6 aa3", "Is it here?");
const notHere = line("not-here", "唔喺度！", "m4 hai2 dou6", "Not here!");
const found = line("found", "搵到你喇！", "wan2 dou2 nei5 laa3", "Found you!");
const again = line("again", "再玩多次！", "zoi3 waan2 do1 ci3", "One more time!");

const places = {
  pillow: { id: "pillow", picture: "t-pillow", name: "Under the pillow" },
  shoe: { id: "shoe", picture: "t-shoe", name: "In a shoe" },
  fridge: { id: "fridge", picture: "t-fridge", name: "By the fridge" },
} satisfies Record<string, Choice>;

const spots = (right: keyof typeof places): Choice[] => Object.values(places).map((place) => ({ ...place, right: place.id === right }));

const story: Story = {
  beats: [
    { id: "phone", kind: "show", picture: "p-wave", note: "The phone wants to hide." },
    {
      id: "shout",
      kind: "say",
      picture: "p-shout",
      ask: "Shout it together.",
      line: where,
      loud: true,
      then: { picture: "p-here", line: here },
      quiet: { picture: "p-listen", note: "Louder!" },
    },
    { id: "dark", kind: "guess", picture: "p-dark", ask: "Where is it?", line: dark, choices: spots("pillow"), then: { picture: "p-found", line: dark } },
    { id: "stinks", kind: "guess", picture: "p-where", ask: "Where is it now?", line: stinks, choices: spots("shoe"), then: { picture: "p-stink", line: stinks } },
    { id: "cold", kind: "guess", picture: "p-where", ask: "And now?", line: cold, choices: spots("fridge"), then: { picture: "p-cold", line: cold } },
    {
      id: "hide",
      kind: "hide",
      picture: "p-hide",
      shout: where,
      here,
      found,
      again,
      places: [
        { ...places.pillow, picture: "t-pillow", clue: dark, scene: "p-dark" },
        { ...places.shoe, picture: "t-shoe", clue: stinks, scene: "p-stink" },
        { ...places.fridge, picture: "t-fridge", clue: cold, scene: "p-cold" },
      ],
    },
    { id: "pot", kind: "show", meaning: true, picture: "p-pot", lines: [isItHere], note: "Grown-up looks in the wrong place." },
    { id: "not-here", kind: "say", picture: "p-pot", cue: isItHere, line: notHere, then: { picture: "p-not-here" } },
    { id: "found", kind: "say", picture: "p-found", line: found, then: { picture: "p-again", line: again } },
  ],
  tonight: { picture: "p-shout", lines: [where, found], ask: "Real hide and seek. Or just look for someone." },
  reply: [
    { id: "said", picture: "t-said-back", name: "They answered", line: here, note: "They played along." },
    { id: "laughed", picture: "t-laughed", name: "They laughed", note: "Then it worked." },
    { id: "puzzled", picture: "t-puzzled", name: "They looked puzzled", note: "Shout it louder next time." },
    { id: "later", picture: "t-not-yet", name: "Not yet", note: "Tonight, then.", later: true },
  ],
};

export const phoneHiding: Lesson = {
  id: "phone-hiding",
  number: 3,
  level: 1,
  title: "The Phone Is Hiding",
  hook: "Hide and seek with a phone that gives itself away.",
  lanes: ["cantonese"],
  audience: "child",
  minutes: 5,
  cover: "p-wave",
  story: () => story,
};
