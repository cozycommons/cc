import type { BiteItem, LaneType } from "../../../src/contracts/watch.ts";
import { syllablesOf } from "../words/syllables";

export type Pool = [BiteItem[], BiteItem[], BiteItem[]];

type Line = [text: string, reading: string, english: string];

interface Dish {
  lane: LaneType;
  id: string;
  title: string;
  intro: string;
  lines: [Line, Line];
  patterns?: string[];
}

function base({ lane, id, title, intro, lines, patterns = [] }: Dish) {
  return {
    id: `family-${id}`,
    lane,
    packId: "family-week",
    title,
    intro,
    band: 1,
    kidSafe: true,
    estSeconds: 40,
    patternTags: patterns,
    phrases: lines.map(([text, reading, english], i) => {
      const syllables = syllablesOf(lane, text, reading);
      if (!syllables) throw new Error(`${id}: one reading per character`);
      return { id: `p${i + 1}`, text, english, syllables, audio: null, f0: null };
    }),
  };
}

const learn = (dish: Dish): BiteItem => ({ ...base(dish), kind: "cultural" });

const reply = (dish: Dish): BiteItem => ({
  ...base(dish),
  kind: "speak",
  turns: [
    { role: "partner", phraseId: "p1" },
    { role: "learner", phraseId: "p2" },
  ],
});

const yue = "cantonese" as const;
const cmn = "mandarin" as const;

export const familyWeek: Record<LaneType, Pool> = {
  cantonese: [
    [
      learn({
        lane: yue, id: "no-sneaking-bites", title: "Don't touch · 唔准", intro: "唔准 plus a verb means don't you dare.",
        patterns: ["m4-zeon2"],
        lines: [
          ["唔准偷食！", "m4 zeon2 tau1 sik6", "No sneaking bites!"],
          ["未洗手，唔准掂啲餃子！", "mei6 sai2 sau2 m4 zeon2 dim3 di1 gaau2 zi2", "Don't touch the dumplings until you wash your hands!"],
        ],
      }),
      learn({
        lane: yue, id: "my-treat", title: "The bill, please · 埋單", intro: "埋單 closes every meal out.",
        lines: [
          ["唔該，埋單", "m4 goi1 maai4 daan1", "The bill, please"],
          ["今餐我請，快啲埋單！", "gam1 caan1 ngo5 ceng2 faai3 di1 maai4 daan1", "This one's on me. Quick, get the bill!"],
        ],
      }),
      learn({
        lane: yue, id: "big-as-a-pillow", title: "Just like… · 好似…噉", intro: "到好似…噉 is how you exaggerate.",
        patterns: ["dou3-hou2-ci5", "hou2-ci5-gam2"],
        lines: [
          ["好似枕頭噉", "hou2 ci5 zam2 tau4 gam2", "Like a pillow"],
          ["個菠蘿包大到好似枕頭噉！", "go3 bo1 lo4 baau1 daai6 dou3 hou2 ci5 zam2 tau4 gam2", "This pineapple bun is as big as a pillow!"],
        ],
      }),
      learn({
        lane: yue, id: "shoes-on", title: "Hurry up · 快啲", intro: "快啲 hurries anyone along.",
        lines: [
          ["快啲着鞋", "faai3 di1 zoek3 haai4", "Hurry and put your shoes on"],
          ["快啲着鞋，巴士就嚟到喇！", "faai3 di1 zoek3 haai4 baa1 si2 zau6 lei4 dou3 laa3", "Hurry and put your shoes on, the bus is almost here!"],
        ],
      }),
      learn({
        lane: yue, id: "beach-tomorrow", title: "Never mind · 算啦", intro: "算啦 lets a plan go without a fuss.",
        patterns: ["syun3-laa1"],
        lines: [
          ["算啦，聽日先去", "syun3 laa1 ting1 jat6 sin1 heoi3", "Never mind, let's go tomorrow"],
          ["落緊大雨，算啦，聽日先去海灘。", "lok6 gan2 daai6 jyu5 syun3 laa1 ting1 jat6 sin1 heoi3 hoi2 taan1", "It's pouring. Never mind, we'll go to the beach tomorrow."],
        ],
      }),
      learn({
        lane: yue, id: "surprise-cake", title: "Don't tell · 唔好", intro: "唔好 plus a verb asks someone not to.",
        lines: [
          ["唔好講出嚟", "m4 hou2 gong2 ceot1 lei4", "Don't say it out loud"],
          ["嫲嫲個蛋糕係驚喜，唔好講出嚟啊！", "maa4 maa4 go3 daan6 gou1 hai6 ging1 hei2 m4 hou2 gong2 ceot1 lei4 aa3", "Grandma's cake is a surprise, so don't say a word!"],
        ],
      }),
      learn({
        lane: yue, id: "your-dads-smile", title: "Looks like · 好似", intro: "好似 spots a family resemblance.",
        patterns: ["hou2-ci5"],
        lines: [
          ["好似你爸爸", "hou2 ci5 nei5 baa4 baa1", "Like your dad"],
          ["你笑起上嚟好似你爸爸。", "nei5 siu3 hei2 soeng5 lei4 hou2 ci5 nei5 baa4 baa1", "You look like your dad when you smile."],
        ],
      }),
    ],
    [
      learn({
        lane: yue, id: "call-grandpa", title: "Ask someone · 叫", intro: "叫 asks someone to do something.",
        lines: [
          ["叫爺爺食飯", "giu3 je4 je4 sik6 faan6", "Call Grandpa to dinner"],
          ["去叫爺爺食飯，啲餸凍喇。", "heoi3 giu3 je4 je4 sik6 faan6 di1 sung3 dung3 laa3", "Go call Grandpa to dinner, the food is getting cold."],
        ],
      }),
      learn({
        lane: yue, id: "soup-almost-ready", title: "Almost done · 差唔多", intro: "差唔多 says it is nearly there.",
        patterns: ["caa1-m4-do1", "bat1-gwo3"],
        lines: [
          ["差唔多煲好", "caa1 m4 do1 bou1 hou2", "Almost done simmering"],
          ["湯差唔多煲好，不過仲未落鹽。", "tong1 caa1 m4 do1 bou1 hou2 bat1 gwo3 zung6 mei6 lok6 jim4", "The soup is almost done, but I haven't added salt yet."],
        ],
      }),
      learn({
        lane: yue, id: "better-than-eating-out", title: "Honestly · 講真", intro: "講真 makes a compliment sound sincere.",
        patterns: ["gong2-zan1"],
        lines: [
          ["好食過出面", "hou2 sik6 gwo3 ceot1 min6", "Tastier than eating out"],
          ["講真，你煮嘅麵好食過出面。", "gong2 zan1 nei5 zyu2 ge3 min6 hou2 sik6 gwo3 ceot1 min6", "Honestly, your noodles beat eating out."],
        ],
      }),
      learn({
        lane: yue, id: "sleepy-but-playing", title: "Even though · 雖然…但係", intro: "雖然 admits it, 但係 stays up anyway.",
        patterns: ["seoi1-jin4-daan6-hai6"],
        lines: [
          ["仲想玩多陣", "zung6 soeng2 waan2 do1 zan6", "Want to play a bit longer"],
          ["雖然好眼瞓，但係仲想玩多陣。", "seoi1 jin4 hou2 ngaan5 fan3 daan6 hai6 zung6 soeng2 waan2 do1 zan6", "I'm sleepy, but I want to play a bit longer."],
        ],
      }),
      learn({
        lane: yue, id: "buying-or-selling", title: "Buy vs. sell · 買 / 賣", intro: "買 rises and 賣 stays low. Only the tone tells them apart.",
        patterns: ["ding6-hai6"],
        lines: [
          ["買生果定係賣生果？", "maai5 saang1 gwo2 ding6 hai6 maai6 saang1 gwo2", "Buying fruit or selling fruit?"],
          ["佢係賣生果嘅，唔係買生果。", "keoi5 hai6 maai6 saang1 gwo2 ge3 m4 hai6 maai5 saang1 gwo2", "They sell fruit, they aren't buying it."],
        ],
      }),
      learn({
        lane: yue, id: "cat-on-my-shoes", title: "Because / so · 因為…所以", intro: "因為 gives the excuse, 所以 lands it.",
        patterns: ["jan1-wai6-so2-ji5"],
        lines: [
          ["隻貓瞓咗", "zek3 maau1 fan3 zo2", "The cat fell asleep"],
          ["因為隻貓瞓咗喺我對鞋度，所以我遲到。", "jan1 wai6 zek3 maau1 fan3 zo2 hai2 ngo5 deoi3 haai4 dou6 so2 ji5 ngo5 ci4 dou3", "The cat fell asleep on my shoes, so I'm late."],
        ],
      }),
      learn({
        lane: yue, id: "not-that-spicy", title: "Actually · 其實", intro: "其實 with 㗎 coaxes someone gently.",
        patterns: ["kei4-sat6"],
        lines: [
          ["試吓先啦", "si3 haa5 sin1 laa1", "Just try it first"],
          ["其實唔辣㗎，你試吓先啦。", "kei4 sat6 m4 laat6 gaa3 nei5 si3 haa5 sin1 laa1", "It's actually not spicy, just try it first."],
        ],
      }),
    ],
    [
      reply({
        lane: yue, id: "spilled-soup", title: "Let it go · 算啦", intro: "算啦 lets someone off kindly.",
        patterns: ["syun3-laa1"],
        lines: [
          ["我唔小心倒瀉咗啲湯。", "ngo5 m4 siu2 sam1 dou2 se2 zo2 di1 tong1", "I spilled the soup by accident."],
          ["算啦，抹乾就得。", "syun3 laa1 maat3 gon1 zau6 dak1", "Never mind, just wipe it up."],
        ],
      }),
      reply({
        lane: yue, id: "hot-or-iced-milk-tea", title: "Hot or iced? · 定係", intro: "定係 offers a choice. Answer in three words.",
        patterns: ["ding6-hai6"],
        lines: [
          ["奶茶要熱定係凍？", "naai5 caa4 jiu3 jit6 ding6 hai6 dung3", "Milk tea, hot or iced?"],
          ["凍嘅，少甜，唔該。", "dung3 ge3 siu2 tim4 m4 goi1", "Iced, less sweet, please."],
        ],
      }),
      reply({
        lane: yue, id: "taller-than-me", title: "Seems like · 好似", intro: "好似 keeps a comparison friendly.",
        patterns: ["hou2-ci5"],
        lines: [
          ["佢高咗好多喎！", "keoi5 gou1 zo2 hou2 do1 wo3", "They've gotten so tall!"],
          ["係啊，好似高過我喇。", "hai6 aa3 hou2 ci5 gou1 gwo3 ngo5 laa3", "Yeah, they seem taller than me now."],
        ],
      }),
      reply({
        lane: yue, id: "the-clock-stopped", title: "Oh, that's why · 原來", intro: "原來 marks the moment it clicks.",
        patterns: ["jyun4-loi4", "m4-gwaai3-zi1-dak1"],
        lines: [
          ["個鐘停咗，所以冇響。", "go3 zung1 ting4 zo2 so2 ji5 mou5 hoeng2", "The clock stopped, so it never rang."],
          ["原來係噉，唔怪之得咁靜。", "jyun4 loi4 hai6 gam2 m4 gwaai3 zi1 dak1 gam3 zing6", "So that's it. No wonder it's so quiet."],
        ],
      }),
      reply({
        lane: yue, id: "just-got-here", title: "No worries · 唔緊要", intro: "Put a late friend at ease.",
        lines: [
          ["唔好意思，我遲咗。", "m4 hou2 ji3 si1 ngo5 ci4 zo2", "Sorry, I'm late."],
          ["唔緊要，我都係啱啱到。", "m4 gan2 jiu3 ngo5 dou1 hai6 ngaam1 ngaam1 dou3", "No worries, I just got here too."],
        ],
      }),
      reply({
        lane: yue, id: "off-the-bus", title: "As soon as · 一…就…", intro: "一…就… promises what comes right after.",
        patterns: ["jat1-zau6"],
        lines: [
          ["你幾時返到屋企？", "nei5 gei2 si4 faan1 dou3 uk1 kei2", "When will you be home?"],
          ["我一落車就打畀你。", "ngo5 jat1 lok6 ce1 zau6 daa2 bei2 nei5", "I'll call you as soon as I get off the bus."],
        ],
      }),
      reply({
        lane: yue, id: "four-hour-soup", title: "No wonder! · 唔怪之得", intro: "唔怪之得 turns a fact into a compliment.",
        patterns: ["m4-gwaai3-zi1-dak1"],
        lines: [
          ["呢煲湯煲咗四個鐘。", "ni1 bou1 tong1 bou1 zo2 sei3 go3 zung1", "This soup simmered for four hours."],
          ["唔怪之得咁好飲！", "m4 gwaai3 zi1 dak1 gam3 hou2 jam2", "No wonder it's so good!"],
        ],
      }),
    ],
  ],
  mandarin: [
    [
      learn({
        lane: cmn, id: "scallion-pancake", title: "Ordering one · 一份 / 一杯", intro: "一 changes tone before the next word: yì bēi, yí fèn.",
        lines: [
          ["一份蔥抓餅", "yí fèn cōng zhuā bǐng", "One scallion pancake"],
          ["老闆，我要一份蔥抓餅跟一杯紅茶。", "lǎo bǎn wǒ yào yí fèn cōng zhuā bǐng gēn yì bēi hóng chá", "Hi, one scallion pancake and one black tea, please."],
        ],
      }),
      learn({
        lane: cmn, id: "wash-hands-first", title: "Don't… · 別", intro: "別 plus a verb means don't you dare.",
        patterns: ["bie2"],
        lines: [
          ["別偷吃！", "bié tōu chī", "No sneaking bites!"],
          ["別偷吃，先去洗手！", "bié tōu chī xiān qù xǐ shǒu", "No sneaking bites, go wash your hands first!"],
        ],
      }),
      learn({
        lane: cmn, id: "fruit-stand", title: "Buy vs. sell · 買 / 賣", intro: "買 dips and 賣 falls. Only the tone tells them apart.",
        lines: [
          ["我去買水果", "wǒ qù mǎi shuǐ guǒ", "I'm going to buy fruit"],
          ["他在市場賣水果", "tā zài shì chǎng mài shuǐ guǒ", "They sell fruit at the market"],
        ],
      }),
      learn({
        lane: cmn, id: "bread-like-a-pillow", title: "Just like… · 好像", intro: "好像 paints the picture.",
        patterns: ["hao3-xiang4"],
        lines: [
          ["好像枕頭", "hǎo xiàng zhěn tou", "Like a pillow"],
          ["這個麵包大得好像枕頭！", "zhè ge miàn bāo dà de hǎo xiàng zhěn tou", "This bread is as big as a pillow!"],
        ],
      }),
      learn({
        lane: cmn, id: "shoes-off", title: "First, then · 先…再", intro: "先 comes first and 再 comes next.",
        lines: [
          ["先脫鞋", "xiān tuō xié", "Take your shoes off first"],
          ["先脫鞋，再進來。", "xiān tuō xié zài jìn lái", "Take your shoes off before you come in."],
        ],
      }),
      learn({
        lane: cmn, id: "secret-cake", title: "Don't · 不要", intro: "不要 plus a verb asks someone not to.",
        lines: [
          ["不要說出來", "bú yào shuō chū lái", "Don't say it out loud"],
          ["奶奶的蛋糕是驚喜，不要說出來！", "nǎi nai de dàn gāo shì jīng xǐ bú yào shuō chū lái", "Grandma's cake is a surprise, so don't say a word!"],
        ],
      }),
      learn({
        lane: cmn, id: "bus-is-coming", title: "Hurry up · 快點", intro: "快點 hurries anyone along.",
        lines: [
          ["快點穿鞋", "kuài diǎn chuān xié", "Hurry and put your shoes on"],
          ["快點穿鞋，公車快來了！", "kuài diǎn chuān xié gōng chē kuài lái le", "Hurry and put your shoes on, the bus is almost here!"],
        ],
      }),
    ],
    [
      learn({
        lane: cmn, id: "no-garbage-truck", title: "Oh, turns out · 原來", intro: "原來 marks what you just found out. In Taiwan, 垃圾 is lè sè.",
        patterns: ["yuan2-lai2"],
        lines: [
          ["垃圾車來了", "lè sè chē lái le", "The garbage truck is here"],
          ["原來今天沒有垃圾車！", "yuán lái jīn tiān méi yǒu lè sè chē", "Turns out there's no garbage truck today!"],
        ],
      }),
      learn({
        lane: cmn, id: "just-one-bite", title: "Actually · 其實", intro: "其實 coaxes someone gently.",
        patterns: ["qi2-shi2"],
        lines: [
          ["先吃一口", "xiān chī yì kǒu", "Have a bite first"],
          ["其實不辣，你先吃一口。", "qí shí bú là nǐ xiān chī yì kǒu", "It's actually not spicy, have a bite first."],
        ],
      }),
      learn({
        lane: cmn, id: "still-time-for-tea", title: "Anyway · 反正", intro: "反正 shrugs off everything before it.",
        patterns: ["fan3-zheng4"],
        lines: [
          ["還有時間", "hái yǒu shí jiān", "There's still time"],
          ["反正還有時間，再喝一杯吧。", "fǎn zhèng hái yǒu shí jiān zài hē yì bēi ba", "There's still time anyway, so have another cup."],
        ],
      }),
      learn({
        lane: cmn, id: "cat-on-the-shoes", title: "Because / so · 因為…所以", intro: "因為 gives the excuse, 所以 lands it.",
        patterns: ["yin1-wei4-suo3-yi3"],
        lines: [
          ["貓睡著了", "māo shuì zháo le", "The cat fell asleep"],
          ["因為貓睡在我的鞋子上，所以我遲到了。", "yīn wèi māo shuì zài wǒ de xié zi shàng suǒ yǐ wǒ chí dào le", "The cat fell asleep on my shoes, so I'm late."],
        ],
      }),
      learn({
        lane: cmn, id: "dinner-with-grandpa", title: "Ask someone · 叫", intro: "叫 asks someone to do something.",
        lines: [
          ["叫爺爺吃飯", "jiào yé ye chī fàn", "Call Grandpa to dinner"],
          ["去叫爺爺吃飯，菜要涼了。", "qù jiào yé ye chī fàn cài yào liáng le", "Go call Grandpa to dinner, the food is getting cold."],
        ],
      }),
      learn({
        lane: cmn, id: "soup-needs-salt", title: "Almost done · 差不多", intro: "差不多 says it is nearly there.",
        patterns: ["dan4-shi4"],
        lines: [
          ["差不多煮好了", "chà bù duō zhǔ hǎo le", "Almost done cooking"],
          ["湯差不多煮好了，但是還沒放鹽。", "tāng chà bù duō zhǔ hǎo le dàn shì hái méi fàng yán", "The soup is almost done, but I haven't added salt yet."],
        ],
      }),
      learn({
        lane: cmn, id: "too-sleepy-to-stop", title: "Even though · 雖然…但是", intro: "雖然 admits it, 但是 stays up anyway.",
        patterns: ["sui1-ran2", "dan4-shi4"],
        lines: [
          ["還想再玩一下", "hái xiǎng zài wán yí xià", "Want to play a bit longer"],
          ["雖然很睏，但是我還想再玩一下。", "suī rán hěn kùn dàn shì wǒ hái xiǎng zài wán yí xià", "I'm sleepy, but I want to play a bit longer."],
        ],
      }),
    ],
    [
      reply({
        lane: cmn, id: "iced-or-hot-tea", title: "Iced or hot? · 還是", intro: "Say the ice and the sweetness in one breath.",
        patterns: ["hai2-shi4"],
        lines: [
          ["你的紅茶要冰的還是熱的？", "nǐ de hóng chá yào bīng de hái shì rè de", "Do you want your black tea iced or hot?"],
          ["冰的，微糖，謝謝。", "bīng de wéi táng xiè xie", "Iced, light sugar, thanks."],
        ],
      }),
      reply({
        lane: cmn, id: "four-hour-broth", title: "No wonder! · 難怪", intro: "難怪 turns a fact into a compliment.",
        patterns: ["nan2-guai4"],
        lines: [
          ["這鍋湯煮了四個小時。", "zhè guō tāng zhǔ le sì ge xiǎo shí", "This soup simmered for four hours."],
          ["難怪這麼好喝！", "nán guài zhè me hǎo hē", "No wonder it's so good!"],
        ],
      }),
      reply({
        lane: cmn, id: "wipe-it-up", title: "Never mind · 算了", intro: "算了 lets someone off kindly.",
        patterns: ["suan4-le"],
        lines: [
          ["我不小心把湯打翻了。", "wǒ bù xiǎo xīn bǎ tāng dǎ fān le", "I knocked the soup over by accident."],
          ["算了，擦乾淨就好。", "suàn le cā gān jìng jiù hǎo", "Never mind, just wipe it clean."],
        ],
      }),
      reply({
        lane: cmn, id: "call-you-after", title: "As soon as · 一…就…", intro: "一…就… promises what comes right after.",
        patterns: ["yi1-jiu4"],
        lines: [
          ["你什麼時候到家？", "nǐ shén me shí hòu dào jiā", "When will you be home?"],
          ["我一下車就打給你。", "wǒ yí xià chē jiù dǎ gěi nǐ", "I'll call you as soon as I get off the bus."],
        ],
      }),
      reply({
        lane: cmn, id: "sorry-im-late", title: "No worries · 沒關係", intro: "Put a late friend at ease.",
        lines: [
          ["不好意思，我遲到了。", "bù hǎo yì si wǒ chí dào le", "Sorry, I'm late."],
          ["沒關係，我也剛到。", "méi guān xi wǒ yě gāng dào", "No worries, I just got here too."],
        ],
      }),
      reply({
        lane: cmn, id: "taller-already", title: "Seems like · 好像", intro: "好像 keeps a comparison friendly.",
        patterns: ["hao3-xiang4"],
        lines: [
          ["他長高了好多！", "tā zhǎng gāo le hǎo duō", "They've gotten so tall!"],
          ["對啊，好像比我高了。", "duì a hǎo xiàng bǐ wǒ gāo le", "Yeah, they seem taller than me now."],
        ],
      }),
      reply({
        lane: cmn, id: "can-you-follow", title: "Can you follow? · 聽得懂", intro: "得 between two verbs asks whether it can be done. It is a light de.",
        lines: [
          ["你聽得懂我說的話嗎？", "nǐ tīng de dǒng wǒ shuō de huà ma", "Can you understand what I'm saying?"],
          ["聽得懂，可是你說得有點快。", "tīng de dǒng kě shì nǐ shuō de yǒu diǎn kuài", "I can, but you speak a little fast."],
        ],
      }),
    ],
  ],
};

export const openPool = [0, 1, 2].map((slot) => [
  ...new Set([...familyWeek.cantonese[slot], ...familyWeek.mandarin[slot]]),
]) as Pool;

const DAY_MS = 86_400_000;
const FIRST_MONDAY = 4;

/** The slot's starter bites, in order from the day's own. */
export function dishesFrom(slot: number, lane: LaneType, day: string): BiteItem[] {
  const dishes = familyWeek[lane][slot - 1];
  const count = Math.floor(Date.parse(day) / DAY_MS) - FIRST_MONDAY;
  const first = ((count % dishes.length) + dishes.length) % dishes.length;
  return [...dishes.slice(first), ...dishes.slice(0, first)];
}

export const dishOfDay = (slot: number, lane: LaneType, day: string): BiteItem => dishesFrom(slot, lane, day)[0];
