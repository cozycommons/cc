import type { LaneType } from "../../../src/contracts/watch.ts";

export interface TryWord {
  word: string;
  reading: string;
  english: string;
}

export interface Listen {
  text: string;
  english: string;
  wrong: [string, string];
  rate: number;
}

interface LaneContent {
  sentence: string;
  english: string;
  words: TryWord[];
  readCards: string[];
  listen: [Listen, Listen];
  say: [string, string];
}

export const content: Record<LaneType, LaneContent> = {
  cantonese: {
    sentence: "食咗飯未呀？",
    english: "Have you eaten yet?",
    words: [
      { word: "食咗", reading: "sik6 zo2", english: "ate, have eaten" },
      { word: "飯", reading: "faan6", english: "rice, a meal" },
      { word: "未", reading: "mei6", english: "not yet" },
      { word: "呀", reading: "aa3", english: "softens the question" },
    ],
    readCards: ["你", "食飯", "埋單", "唔該晒", "劇透"],
    listen: [
      { text: "你食咗飯未呀？", english: "Have you eaten yet?", wrong: ["Where are you going?", "Do you want tea?"], rate: 0.7 },
      {
        text: "一陣得唔得閒落街行下呀？",
        english: "Are you free to take a walk in a bit?",
        wrong: ["Did you finish your homework?", "Can you turn the TV down?"],
        rate: 1.1,
      },
    ],
    say: ["食咗飯未呀", "買 · 賣"],
  },
  mandarin: {
    sentence: "吃飽了沒？",
    english: "Have you eaten yet?",
    words: [
      { word: "吃飽", reading: "chī bǎo", english: "to eat your fill" },
      { word: "了", reading: "le", english: "it has happened" },
      { word: "沒", reading: "méi", english: "not yet, makes it a question" },
    ],
    readCards: ["你", "吃飯", "買單", "不好意思", "劇透"],
    listen: [
      { text: "你吃飽了沒？", english: "Have you eaten yet?", wrong: ["Where are you going?", "Do you want tea?"], rate: 0.7 },
      {
        text: "等一下有沒有空出去走走？",
        english: "Are you free to take a walk in a bit?",
        wrong: ["Did you finish your homework?", "Can you turn the TV down?"],
        rate: 1.1,
      },
    ],
    say: ["吃飽了沒", "買 · 賣"],
  },
};
