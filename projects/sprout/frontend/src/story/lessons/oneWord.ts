import { linesOf } from "../lines";
import type { Choice, GuessBeat, Lesson, Story } from "../types";

const line = linesOf("one-word");
const hold = line("hold", "唔該！", "m4 goi1", "Hold it! Thanks!");
const waiter = line("waiter", "唔該！", "m4 goi1", "Excuse me!");
const thanks = line("thanks", "唔該。", "m4 goi1", "Thanks.");
const through = line("through", "唔該借借！", "m4 goi1 ze3 ze3", "Excuse me, let me through!");
const stop = line("stop", "前面有落，唔該！", "cin4 min6 jau5 lok6, m4 goi1", "Let me off up ahead, please!");
const forOrange = line("for-orange", "唔該！", "m4 goi1", "Thanks!");
const sayDoZe = line("say-do-ze", "要講多謝㗎！", "jiu3 gong2 do1 ze6 gaa3", 'You say "do ze" for that!');
const gift = line("gift", "多謝。", "do1 ze6", "Thank you (for a gift).");
const tonight = line("tonight", "唔該。", "m4 goi1", "Thanks. / Excuse me.");
const noNeed = line("no-need", "唔使。", "m4 sai2", "Don't mention it.");

const jobs = {
  hold: { id: "hold", picture: "t-hold-door", name: "Hold the door" },
  call: { id: "call", picture: "t-call", name: "Call the waiter" },
  thanks: { id: "thanks", picture: "t-thanks", name: "Say thanks" },
  through: { id: "through", picture: "t-through", name: "Get past" },
  stop: { id: "stop", picture: "t-stop", name: "Stop the bus" },
} satisfies Record<string, Choice>;

const pick = (right: keyof typeof jobs, ...others: (keyof typeof jobs)[]): Choice[] =>
  [right, ...others].map((id) => ({ ...jobs[id], right: id === right })).sort((a, b) => a.id.localeCompare(b.id));

const handed = (id: string, picture: GuessBeat["picture"], isGift: boolean): GuessBeat => ({
  id,
  kind: "guess",
  picture,
  ask: "Favour or gift?",
  choices: [
    { id: "favour", word: tonight, name: "For a favour", right: !isGift },
    { id: "gift", word: gift, name: "For a gift", right: isGift },
  ],
});

const story: Story = {
  beats: [
    { id: "lift", kind: "guess", picture: "m-lift-closing", ask: "What does he want?", line: hold, choices: pick("hold", "call", "stop"), then: { picture: "m-lift-open" } },
    { id: "cafe", kind: "guess", picture: "m-cafe-call", ask: "What does he want?", line: waiter, choices: pick("call", "hold", "through"), then: { picture: "m-cafe-coming" } },
    { id: "water", kind: "guess", picture: "m-water", ask: "And now?", line: thanks, choices: pick("thanks", "call", "stop"), then: { picture: "m-water" } },
    { id: "train", kind: "guess", picture: "m-train-stuck", ask: "What does he want?", line: through, choices: pick("through", "thanks", "hold"), then: { picture: "m-train-through" } },
    { id: "bus", kind: "guess", picture: "m-bus-coming", ask: "What does he want?", line: stop, choices: pick("stop", "through", "call"), then: { picture: "m-bus-stops" } },
    { id: "orange", kind: "show", picture: "m-orange", lines: [forOrange] },
    {
      id: "why",
      kind: "guess",
      picture: "m-orange-laugh",
      ask: "Why is she laughing?",
      line: sayDoZe,
      choices: [
        { id: "gift", picture: "t-gift", name: "It was a gift", right: true },
        { id: "hat", picture: "t-hat", name: "His hat" },
        { id: "loud", picture: "t-loud", name: "Too loud" },
      ],
      then: { picture: "m-orange", line: gift, note: "A gift gets its own word." },
    },
    {
      id: "tune",
      kind: "tune",
      picture: "m-bow",
      ask: "Hum low. Then hold it high.",
      tunes: [{ line: tonight, picture: "t-doorbell", move: "A hum, then a doorbell held down", marks: [0, 1] }],
    },
    { id: "hat", kind: "show", picture: "m-hat", note: "Now you wear the hat." },
    { id: "say-lift", kind: "say", picture: "m-lift-closing", line: hold, then: { picture: "m-lift-open" }, quiet: { picture: "m-lift-shut", note: "The doors shut." } },
    { id: "say-train", kind: "say", picture: "m-train-stuck", line: through, then: { picture: "m-train-through" }, quiet: { picture: "m-train-stuck", note: "Nobody moved." } },
    handed("tea", "t-tea", false),
    handed("birthday", "t-birthday", true),
    handed("door", "t-door", false),
    handed("envelope", "t-red-envelope", true),
    { id: "say-gift", kind: "say", picture: "t-red-envelope", line: gift, then: { picture: "m-orange" } },
    {
      id: "say-bus",
      kind: "say",
      picture: "m-bus-coming",
      ask: "Shout, or it will not stop.",
      line: stop,
      loud: true,
      then: { picture: "m-bus-stops" },
      quiet: { picture: "m-bus-past", note: "Too quiet. It drove past." },
    },
  ],
  tonight: { picture: "m-bow", lines: [tonight], ask: "Three times, for three different jobs." },
  reply: [
    { id: "said", picture: "t-said-back", name: "They answered", line: noNeed, note: "You were understood." },
    { id: "laughed", picture: "t-laughed", name: "They laughed", note: "A good sign. Say it again." },
    { id: "puzzled", picture: "t-puzzled", name: "They looked puzzled", note: "Hum low, then hold it high." },
    { id: "later", picture: "t-not-yet", name: "Not yet", note: "Tonight, then.", later: true },
  ],
};

export const oneWord: Lesson = {
  id: "one-word",
  number: 1,
  level: 1,
  title: "The Man With One Word",
  hook: "One word gets him through a whole day in Hong Kong.",
  lanes: ["cantonese"],
  audience: "adult",
  minutes: 6,
  cover: "m-bow",
  story: () => story,
};
