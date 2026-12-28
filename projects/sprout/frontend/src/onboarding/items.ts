import type { StarterLanguage } from "../languages";
import { lineAudioUrl } from "../spokenLines";
import type { PictureId } from "./pictures";

/** Text and readings are the checked lines of the level check. Do not reword one without a dictionary source. */
export interface CheckLine {
  text: string;
  reading: string;
  english: string;
}

export interface SpokenCheckLine extends CheckLine {
  /** Names its recording. */
  id: string;
}

export interface TuneWord {
  line: SpokenCheckLine;
  picture: PictureId;
  name: string;
  /** What the device voice is given when it reads the word alone with another tone. Never shown. */
  sounds?: string;
}

export interface TunePair {
  first: TuneWord;
  second: TuneWord;
}

interface LaneItems {
  ear: readonly (readonly SpokenCheckLine[])[];
  mouth: readonly SpokenCheckLine[];
  tune: readonly TunePair[];
  /** The right sign comes first. */
  signs: readonly (readonly CheckLine[])[];
  messages: readonly CheckLine[];
}

export const items: Record<StarterLanguage, LaneItems> = {
  cantonese: {
    ear: [
      [{ id: "check-e1", text: "飲啲水啦。", reading: "jam2 di1 seoi2 laa1", english: "Drink some water." }],
      [{ id: "check-e2", text: "出面好凍啊，著多件衫啦。", reading: "ceot1 min6 hou2 dung3 aa3, zoek3 do1 gin6 saam1 laa1", english: "It's cold out, so put on another layer." }],
      [{ id: "check-e3", text: "聽日唔使返學，不過要去婆婆度食飯。", reading: "ting1 jat6 m4 sai2 faan1 hok6, bat1 gwo3 jiu3 heoi3 po4 po2 dou6 sik6 faan6", english: "No school tomorrow, but we have to go to Grandma's for a meal." }],
      [{ id: "check-e4", text: "我去到先發現唔記得帶銀包，好彩撞到阿May，佢借咗一百蚊畀我。", reading: "ngo5 heoi3 dou3 sin1 faat3 jin6 m4 gei3 dak1 daai3 ngan4 baau1, hou2 coi2 zong6 dou2 aa3 mei1, keoi5 ze3 zo2 jat1 baak3 man1 bei2 ngo5", english: "I only noticed when I got there that I'd forgotten my wallet. Luckily I bumped into May, and she lent me a hundred." }],
      [{ id: "check-e5-1", text: "你覺得佢煮嘅嘢點啊？", reading: "nei5 gok3 dak1 keoi5 zyu2 ge3 je5 dim2 aa3", english: "What did you think of their cooking?" }, { id: "check-e5-2", text: "嗯……佢個人幾好㗎。", reading: "ng6, keoi5 go3 jan4 gei2 hou2 gaa3", english: "Hmm... they're a nice person." }],
    ],
    mouth: [
      { id: "check-m1", text: "唔該婆婆。", reading: "m4 goi1 po4 po2", english: "Thank you, Grandma." },
      { id: "check-m2", text: "夠喇，我好飽喇，唔該。", reading: "gau3 laa3, ngo5 hou2 baau2 laa3, m4 goi1", english: "That's enough, I'm really full, thanks." },
      { id: "check-m3", text: "呢個幾多錢啊？我要兩個。", reading: "ni1 go3 gei2 do1 cin2 aa3? ngo5 jiu3 loeng5 go3", english: "How much is this one? I want two." },
      { id: "check-m4", text: "唔好意思啊，架巴士等極都唔嚟，我行過嚟㗎。", reading: "m4 hou2 ji3 si1 aa3, gaa3 baa1 si2 dang2 gik6 dou1 m4 lei4, ngo5 haang4 gwo3 lei4 gaa3", english: "Sorry, I waited forever and the bus never came, so I walked here." },
      { id: "check-m5", text: "我知你好攰，不過諗清楚先啦，搵到新工先辭都未遲㗎。", reading: "ngo5 zi1 nei5 hou2 gui6, bat1 gwo3 nam2 cing1 co2 sin1 laa1, wan2 dou2 san1 gung1 sin1 ci4 dou1 mei6 ci4 gaa3", english: "I know you're worn out, but think it through first. You can always quit once you've found another job." },
    ],
    tune: [
      {
        first: { line: { id: "check-t1-1", text: "湯", reading: "tong1", english: "soup" }, picture: "soup", name: "soup" },
        second: { line: { id: "check-t1-2", text: "糖", reading: "tong2", english: "sweet, candy" }, picture: "candy", name: "a sweet", sounds: "躺" },
      },
      {
        first: { line: { id: "check-t2-1", text: "蟹", reading: "haai5", english: "crab" }, picture: "crab", name: "a crab" },
        second: { line: { id: "check-t2-2", text: "鞋", reading: "haai4", english: "shoe" }, picture: "shoe", name: "a shoe" },
      },
      {
        first: { line: { id: "check-t3-1", text: "凍", reading: "dung3", english: "cold" }, picture: "cold", name: "cold" },
        second: { line: { id: "check-t3-2", text: "洞", reading: "dung6", english: "hole" }, picture: "hole", name: "a hole" },
      },
    ],
    signs: [
      [{ text: "女", reading: "neoi5", english: "women" }, { text: "男", reading: "naam4", english: "men" }, { text: "出", reading: "ceot1", english: "out" }],
      [{ text: "牛肉麵", reading: "ngau4 juk6 min6", english: "beef noodles" }, { text: "牛肉湯", reading: "ngau4 juk6 tong1", english: "beef soup" }, { text: "雞湯麵", reading: "gai1 tong1 min6", english: "chicken soup noodles" }],
      [{ text: "星期日休息", reading: "sing1 kei4 jat6 jau1 sik1", english: "closed Sundays" }, { text: "下午三點開門", reading: "haa6 ng5 saam1 dim2 hoi1 mun4", english: "opens at 3 pm" }, { text: "今日休息", reading: "gam1 jat6 jau1 sik1", english: "closed today" }],
    ],
    messages: [
      { text: "唔使等我食飯，留啲湯畀我就得。", reading: "m4 sai2 dang2 ngo5 sik6 faan6, lau4 di1 tong1 bei2 ngo5 zau6 dak1", english: "Don't wait for me to eat, just leave me some soup." },
      { text: "星期六我睇下趕唔趕得切啦，你哋唔使預我住。", reading: "sing1 kei4 luk6 ngo5 tai2 haa5 gon2 m4 gon2 dak1 cit3 laa1, nei5 dei6 m4 sai2 jyu6 ngo5 zyu6", english: "I'll see if I can make it on Saturday, don't count me in for now." },
    ],
  },
  mandarin: {
    ear: [
      [{ id: "check-e1", text: "喝水喔。", reading: "hē shuǐ o", english: "Drink some water, okay?" }],
      [{ id: "check-e2", text: "外面很冷喔，多穿一件衣服。", reading: "wàimiàn hěn lěng o, duō chuān yí jiàn yīfú", english: "It's cold out, so put on another layer." }],
      [{ id: "check-e3", text: "明天不用上學，可是要去外婆家吃飯。", reading: "míngtiān búyòng shàngxué, kěshì yào qù wàipó jiā chīfàn", english: "No school tomorrow, but we have to go to Grandma's for a meal." }],
      [{ id: "check-e4", text: "我到了才發現忘了帶錢包，還好遇到小美，她先借我一百塊。", reading: "wǒ dào le cái fāxiàn wàng le dài qiánbāo, hái hǎo yùdào Xiǎoměi, tā xiān jiè wǒ yì bǎi kuài", english: "I only noticed when I got there that I'd forgotten my wallet. Luckily I bumped into Xiaomei, and she lent me a hundred." }],
      [{ id: "check-e5-1", text: "你覺得他煮的菜怎麼樣？", reading: "nǐ juéde tā zhǔ de cài zěnmeyàng", english: "What did you think of their cooking?" }, { id: "check-e5-2", text: "嗯……他人很好啦。", reading: "en, tā rén hěn hǎo la", english: "Hmm... they're a nice person." }],
    ],
    mouth: [
      { id: "check-m1", text: "謝謝阿嬤。", reading: "xièxie āmà", english: "Thank you, Grandma." },
      { id: "check-m2", text: "不用了，我吃飽了，謝謝。", reading: "búyòng le, wǒ chībǎo le, xièxie", english: "No need, I'm full, thank you." },
      { id: "check-m3", text: "這個多少錢？我要兩個。", reading: "zhège duōshǎo qián? wǒ yào liǎng ge", english: "How much is this one? I want two." },
      { id: "check-m4", text: "不好意思，公車一直等不到，我是走過來的。", reading: "bù hǎoyìsi, gōngchē yìzhí děng bú dào, wǒ shì zǒu guòlái de", english: "Sorry, I waited forever and the bus never came, so I walked here." },
      { id: "check-m5", text: "我知道你很累，可是你再想一下啦，找到新工作再辭也不遲。", reading: "wǒ zhīdào nǐ hěn lèi, kěshì nǐ zài xiǎng yíxià la, zhǎodào xīn gōngzuò zài cí yě bù chí", english: "I know you're worn out, but think it over. You can always quit once you've found another job." },
    ],
    tune: [
      {
        first: { line: { id: "check-t1-1", text: "書", reading: "shū", english: "book" }, picture: "book", name: "a book" },
        second: { line: { id: "check-t1-2", text: "樹", reading: "shù", english: "tree" }, picture: "tree", name: "a tree" },
      },
      {
        first: { line: { id: "check-t2-1", text: "湯", reading: "tāng", english: "soup" }, picture: "soup", name: "soup" },
        second: { line: { id: "check-t2-2", text: "糖", reading: "táng", english: "sweet, candy" }, picture: "candy", name: "a sweet" },
      },
      {
        first: { line: { id: "check-t3-1", text: "魚", reading: "yú", english: "fish" }, picture: "fish", name: "a fish" },
        second: { line: { id: "check-t3-2", text: "雨", reading: "yǔ", english: "rain" }, picture: "rain", name: "rain" },
      },
    ],
    signs: [
      [{ text: "女", reading: "nǚ", english: "women" }, { text: "男", reading: "nán", english: "men" }, { text: "出", reading: "chū", english: "out" }],
      [{ text: "牛肉麵", reading: "niúròumiàn", english: "beef noodles" }, { text: "牛肉湯", reading: "niúròu tāng", english: "beef soup" }, { text: "雞湯麵", reading: "jītāng miàn", english: "chicken soup noodles" }],
      [{ text: "星期日休息", reading: "xīngqírì xiūxí", english: "closed Sundays" }, { text: "下午三點開門", reading: "xiàwǔ sān diǎn kāimén", english: "opens at 3 pm" }, { text: "今日休息", reading: "jīnrì xiūxí", english: "closed today" }],
    ],
    messages: [
      { text: "不用等我吃飯，留一點湯給我就好。", reading: "búyòng děng wǒ chīfàn, liú yìdiǎn tāng gěi wǒ jiù hǎo", english: "Don't wait for me to eat, just leave me some soup." },
      { text: "星期六我看看來不來得及，你們先不用算我。", reading: "xīngqíliù wǒ kànkàn lái bù lái dé jí, nǐmen xiān búyòng suàn wǒ", english: "I'll see if I can make it on Saturday, don't count me in for now." },
    ],
  },
};

/** Every line of the check that is said aloud. Signs and messages are only read. */
export const spokenCheckLines = (lane: StarterLanguage): SpokenCheckLine[] => {
  const { ear, mouth, tune } = items[lane];
  return [...ear.flat(), ...mouth, ...tune.flatMap(({ first, second }) => [first.line, second.line])];
};

/** With a recording of every line, the check does not need a device voice. */
export const checkIsRecorded = (lane: StarterLanguage) => spokenCheckLines(lane).every((line) => lineAudioUrl(lane, line));

/** `spoken` choices are read aloud in order. The others are pictures that need no words. */
export interface Choice {
  picture: PictureId;
  label: string;
}

interface PictureQuestion {
  ask: string;
  /** Who is talking, when the pictures need it. */
  stage?: PictureId;
  spoken?: boolean;
  /** The right one comes first. */
  choices: readonly Choice[];
}

export const earQuestions: readonly PictureQuestion[] = [
  {
    ask: "Which one fits?",
    choices: [
      { picture: "drink-water", label: "A child drinking a glass of water" },
      { picture: "rice", label: "A bowl of rice" },
      { picture: "shoes", label: "A pair of shoes" },
      { picture: "bed", label: "A bed" },
    ],
  },
  {
    ask: "What will the child do now?",
    choices: [
      { picture: "jacket-on", label: "The child pulls on a second jacket" },
      { picture: "jacket-off", label: "The child takes a jacket off" },
      { picture: "iced-drink", label: "The child has an iced drink" },
      { picture: "umbrella", label: "The child opens an umbrella" },
    ],
  },
  {
    ask: "What happens tomorrow?",
    choices: [
      { picture: "at-grandmas", label: "Eating at Grandma's table, with the school bag left at home" },
      { picture: "school-then-grandma", label: "School first, then Grandma's" },
      { picture: "home-in-bed", label: "At home in bed all day" },
      { picture: "grandma-at-school", label: "Grandma comes to the school" },
    ],
  },
  {
    ask: "What happened with the money?",
    stage: "caller",
    choices: [
      { picture: "friend-lends", label: "A friend hands money to the person in red" },
      { picture: "speaker-lends", label: "The person in red hands money to a friend" },
      { picture: "finds-wallet", label: "The person in red finds a wallet in the street" },
      { picture: "buys-wallet", label: "The person in red buys a wallet" },
    ],
  },
  {
    ask: "Did the second person like the food?",
    stage: "two-friends",
    spoken: true,
    choices: [
      { picture: "being-kind", label: "No, and they are being kind about it" },
      { picture: "loved-it", label: "Yes, very much" },
      { picture: "not-tried", label: "They haven't tried it" },
      { picture: "cooked-it", label: "They cooked it themselves" },
    ],
  },
];

export const scenes: readonly { picture: PictureId; say: string; short: string; syllables: number }[] = [
  { picture: "grandma-tea", say: "Grandma hands you a cup of tea. Say something to her.", short: "Grandma hands you tea. Say something", syllables: 2 },
  { picture: "more-food", say: "She wants to give you more food. You are full. Say no kindly.", short: "You are full. Say no kindly", syllables: 4 },
  { picture: "cake-shop", say: "You are in a shop. Point at this cake. Ask the price, then say you want two.", short: "Ask the price. You want two", syllables: 7 },
  { picture: "late-bus", say: "You are late. Tell your friend why. The bus never came, so you walked.", short: "The bus never came, so you walked", syllables: 11 },
  { picture: "quit-job", say: "Your friend wants to quit a good job tomorrow. Disagree kindly, and give a reason.", short: "Disagree kindly, and say why", syllables: 14 },
];

export const signQuestions: readonly { ask: string; look: "door" | "menu" | "shop" }[] = [
  { ask: "Which one is the women's toilet?", look: "door" },
  { ask: "Which one is beef noodles?", look: "menu" },
  { ask: "It's Monday morning. Which shop can you go into?", look: "shop" },
];

export const messageQuestions: readonly PictureQuestion[] = [
  {
    ask: "What does your friend want you to do?",
    spoken: true,
    choices: [
      { picture: "eat-save-soup", label: "Eat without them, and save some soup" },
      { picture: "wait-to-eat", label: "Wait for them to eat" },
      { picture: "bring-soup", label: "Bring them soup" },
      { picture: "cook-for-them", label: "Cook for them" },
    ],
  },
  {
    ask: "Is this person coming on Saturday?",
    spoken: true,
    choices: [
      { picture: "not-coming", label: "Probably not" },
      { picture: "coming", label: "Yes" },
      { picture: "coming-late", label: "Yes, but late" },
      { picture: "you-come", label: "They are asking you to come" },
    ],
  },
];
