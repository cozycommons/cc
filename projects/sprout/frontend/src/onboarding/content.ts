import type { LaneType } from "../../../src/contracts/watch.ts";
import type { Saying } from "../critters/Bubble";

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

const saying = (text: string, reading: string, english: string): Saying => ({ text, reading, english });

export const stamps: Record<LaneType, string> = { cantonese: "掂", mandarin: "讚" };

export const lines = {
  cantonese: {
    buddy: saying("你好！", "nei5 hou2", "Hello!"),
    lane: saying("去邊呀？", "heoi3 bin1 aa3", "Where are we going?"),
    who: saying("你係邊個呀？", "nei5 hai6 bin1 go3 aa3", "Who are you?"),
    try: saying("試下啦！", "si3 haa5 laa1", "Give it a try!"),
    read: saying("識唔識呀？", "sik1 m4 sik1 aa3", "Do you know it?"),
    ear: saying("聽下！", "teng1 haa5", "Have a listen!"),
    speak: saying("講啦！", "gong2 laa1", "Say it!"),
    done: saying("得咗！", "dak1 zo2", "We did it!"),
  },
  mandarin: {
    buddy: saying("你好！", "nǐ hǎo", "Hello!"),
    lane: saying("去哪裡？", "qù nǎ lǐ", "Where are we going?"),
    who: saying("你是誰？", "nǐ shì shéi", "Who are you?"),
    try: saying("試試看！", "shì shì kàn", "Give it a try!"),
    read: saying("看得懂嗎？", "kàn de dǒng ma", "Can you read it?"),
    ear: saying("聽聽看！", "tīng tīng kàn", "Have a listen!"),
    speak: saying("說說看！", "shuō shuō kàn", "Say it!"),
    done: saying("成功了！", "chéng gōng le", "We did it!"),
  },
} satisfies Record<LaneType, Record<string, Saying>>;
