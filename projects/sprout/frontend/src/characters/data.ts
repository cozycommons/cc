export interface CharReading {
  reading: string;
  tone: number;
}

export interface CharEntry {
  char: string;
  radical: string;
  radicalMeaning: string;
  gloss: string;
  canto: CharReading;
  mando: CharReading;
  hint: string;
}

type RawCharRow = readonly [
  char: string,
  radical: string,
  radicalMeaning: string,
  gloss: string,
  canto: string,
  mando: string,
  hint: string,
];

const MANDARIN_MARKS = ["\u0304", "\u0301", "\u030c", "\u0300"] as const;

function cantoTone(reading: string): number {
  const n = Number(reading.at(-1));
  return n >= 1 && n <= 6 ? n : 1;
}

function mandoTone(reading: string): number {
  const nfd = reading.normalize("NFD");
  const idx = MANDARIN_MARKS.findIndex((mark) => nfd.includes(mark));
  return idx === -1 ? 5 : idx + 1;
}

// 100% original linguistic notes using standard Kangxi radicals, HK Jyutping, and Taiwan Mandarin Pinyin.
const RAW_ROWS: readonly RawCharRow[] = [
  ["原", "厂", "cliff", "origin; source", "jyun4", "yuán", "A spring (泉) flowing out from beneath a cliff (厂) — the original source."],
  ["來", "人", "person", "to come", "loi4", "lái", "Originally a stalk of wheat, borrowed to mean arriving or coming toward you."],
  ["其", "八", "divide", "its; that; really", "kei4", "qí", "A woven winnowing basket on a stand, used as a pronoun pointing to something."],
  ["實", "宀", "roof", "solid; real; full", "sat6", "shí", "Strings of shells (貫) stored under a roof (宀) — full, real, and solid."],
  ["跟", "足", "foot", "to follow; heel", "gan1", "gēn", "A foot (足) plus 艮 (heel/turn) — stepping right behind someone."],
  ["住", "亻", "person", "to stay; live; hold", "zyu6", "zhù", "A person (亻) standing by a steady lamp flame (主) — staying put."],
  ["因", "囗", "enclosure", "cause; because", "jan1", "yīn", "A person (大) resting on a mat inside a frame (囗) — what something rests on."],
  ["為", "爪", "claw", "to be; do; for", "wai4", "wèi", "A hand guiding an elephant in ancient script — acting, doing, or serving a purpose."],
  ["但", "亻", "person", "but; however", "daan6", "dàn", "A person (亻) facing a rising morning sun (旦) — a sudden turn or contrast."],
  ["係", "亻", "person", "to be; link", "hai6", "xì", "A person (亻) tied by a silk thread (系) — connecting two things as 'is'."],
  ["好", "女", "woman", "good; very", "hou2", "hǎo", "A mother (女) with a child (子) side by side — warmth, goodness, well-being."],
  ["似", "亻", "person", "resemble; seem", "ci5", "sì", "A person (亻) beside 以 — mirroring or looking just like another."],
  ["所", "戶", "door", "place; therefore", "so2", "suǒ", "An axe (斤) by a wooden door (戶) — a specific place or basis for a result."],
  ["以", "人", "person", "by means of; so", "ji5", "yǐ", "Originally a digging tool held in hand — using something as a means."],
  ["講", "言", "speech", "to speak; say", "gong2", "jiǎng", "Speech (言) arranged like timber beams (冓) — putting ideas into spoken words."],
  ["真", "目", "eye", "true; genuine", "zan1", "zhēn", "Seeing straight down with an eye (目) on a stand — clear and genuine."],
  ["雖", "隹", "short bird", "although; even if", "seoi1", "suī", "Mouth (口), insect (虫), and bird (隹) — a classic phonetic loan for 'even though'."],
  ["然", "灬", "fire", "so; like that", "jin4", "rán", "Fire dots (灬) beneath roasting meat (肰) — now used to mean 'thus / indeed'."],
  ["一", "一", "one", "one; as soon as", "jat1", "yī", "A single horizontal stroke — one unit, or one instant triggering the next."],
  ["就", "尢", "lame", "then; right away", "zau6", "jiù", "Approaching a tall tower (京) — moving straight toward an outcome."],
  ["算", "竹", "bamboo", "to count; figure", "syun3", "suàn", "Bamboo counting rods (竹) checked with eyes (目) and two hands (廾)."],
  ["啦", "口", "mouth", "final particle", "laa1", "la", "Mouth (口) plus phonetic 拉 — softens a statement or suggestion."],
  ["唔", "口", "mouth", "not (Cantonese)", "m4", "wú", "Mouth (口) plus phonetic 吾 — everyday Cantonese negation."],
  ["怪", "忄", "heart", "strange; blame", "gwaai3", "guài", "Heart (忄) startled by something unfamiliar (圣) — odd or surprising."],
  ["之", "丿", "slash", "of; it (literary)", "zi1", "zhī", "A sprout stepping out from a base line — classic linker meaning 'of'."],
  ["得", "彳", "step", "get; can; able", "dak1", "dé", "Footstep (彳) reaching out a hand (寸) to pick up a shell — obtaining or managing."],
  ["本", "木", "tree", "root; origin; book", "bun2", "běn", "A tree (木) with a mark across its roots — where things originally start."],
  ["噉", "口", "mouth", "like this; so", "gam2", "gǎn", "Mouth (口) plus phonetic 敢 — Cantonese for 'in this way'."],
  ["到", "刂", "knife", "arrive; to; until", "dou3", "dào", "An arrow reaching the ground (至) plus phonetic 刂 — arriving at a point."],
  ["差", "工", "work", "differ; fall short", "caa1", "chà", "Sheaves parting apart over work (工) — a gap or slight difference."],
  ["多", "夕", "evening", "many; much; more", "do1", "duō", "Two evening moons (夕) stacked together — plenty, more than one."],
  ["不", "一", "one", "not; no", "bat1", "bù", "A seed calyx or bird soaring upward — standard negation meaning 'not'."],
  ["過", "辶", "walk", "pass; cross; exceed", "gwo3", "guò", "Walking road (辶) with phonetic 咼 — stepping across or past something."],
  ["定", "宀", "roof", "settled; or (HK)", "ding6", "dìng", "A foot (疋) resting safely under a roof (宀) — fixed, steady, or deciding."],
  ["准", "冫", "ice", "allow; permit", "zeon2", "zhǔn", "Water/ice level (冫) with a bird (隹) — a clear standard or permission."],
  ["後", "彳", "step", "after; behind", "hau6", "hòu", "Footstep (彳) with a trailing thread (幺) and slow foot (夂) — coming afterward."],
  ["是", "日", "sun", "to be; right", "si6", "shì", "Sun (日) shining over straight steps (疋) — clear, right, and 'to be'."],
  ["像", "亻", "person", "resemble; likeness", "zoeng6", "xiàng", "A person (亻) paired with elephant (象) — an image or resemblance."],
  ["說", "言", "speech", "to speak; say", "syut3", "shuō", "Speech (言) with joyful release (兌) — explaining or speaking aloud."],
  ["的", "白", "white", "possessive; of", "dik1", "de", "Bright white (白) target with a ladle (勺) — links modifiers to nouns."],
  ["了", "亅", "hook", "completed; change", "liu5", "le", "A wrapped child's silhouette — marks a finished action or new state."],
  ["難", "隹", "short bird", "hard; difficult", "naan4", "nán", "A bird (隹) caught in parched earth (𦰩) — tough to pull off."],
  ["結", "糸", "silk", "tie; settle; fruit", "git3", "jié", "Silk thread (糸) tied cleanly (吉) — binding together or settling a tab."],
  ["果", "木", "tree", "fruit; result", "gwo2", "guǒ", "A round fruit (田) hanging at the top of a tree (木) — the outcome."],
  ["還", "辶", "walk", "still; return; or", "waan4", "hái", "Walking path (辶) looping back (睘) — returning, still, or choosing between options."],
  ["反", "又", "right hand", "reverse; opposite", "faan2", "fǎn", "A hand (又) flipping a cliff/sheet over (厂) — turning things around."],
  ["正", "止", "stop", "straight; right", "zing3", "zhèng", "A foot (止) marching straight to a line (一) — upright, exact, proper."],
  ["別", "刂", "knife", "don't; separate", "bit6", "bié", "A knife (刂) parting bone from meat — separating, or telling someone 'don't'."],
  ["埋", "土", "earth", "bury; draw close", "maai4", "mái", "Earth (土) covering a village plot (里) — in Cantonese, closing up or finishing."],
  ["單", "口", "mouth", "single; bill; list", "daan1", "dān", "A simple forked hunting tool — a single sheet, order slip, or restaurant bill."],
  ["帳", "巾", "cloth", "account; bill; tent", "zoeng3", "zhàng", "Cloth (巾) stretched long (長) — a canopy, and by extension a ledger or bill."],
  ["微", "彳", "step", "tiny; light; subtle", "mei4", "wēi", "Soft footsteps (彳) among hills and wisps — faint, slight, like light sugar."],
  ["糖", "米", "rice", "sugar; candy", "tong4", "táng", "Rice grain (米) with phonetic 唐 — sweet crystals made from plants."],
  ["湯", "氵", "water", "soup; broth", "tong1", "tāng", "Water drops (氵) heated by sun rays (昜) — warm, simmering soup."],
  ["買", "貝", "shell", "to buy", "maai5", "mǎi", "A net (罒) gathering cowrie-shell money (貝) — purchasing goods."],
  ["賣", "貝", "shell", "to sell", "maai6", "mài", "Going out (出) above buy (買) — sending goods out for shells."],
  ["少", "小", "small", "few; less; young", "siu2", "shǎo", "Small (小) with a trimming slash (丿) — pared down to less."],
  ["甜", "甘", "sweet", "sweet", "tim4", "tián", "A tongue (舌) tasting sweetness (甘) — literally sweet on the tongue."],
  ["在", "土", "earth", "at; exist; in", "zoi6", "zài", "A sprout rooted in earth (土) — being right there in a place."],
  ["老", "老", "old", "old; always", "lou5", "lǎo", "An elder leaning on a staff — seasoned, familiar, or respectful."],
  ["認", "言", "speech", "recognize; admit", "jing6", "rèn", "Speech (言) plus patient heart (忍) — knowing someone or acknowledging."],
  ["我", "戈", "halberd", "I; me", "ngo5", "wǒ", "An ornate ceremonial pole-axe borrowed early on for 'I / me'."],
  ["你", "亻", "person", "you", "nei5", "nǐ", "A person (亻) paired with phonetic 爾 — addressing the person in front of you."],
  ["佢", "亻", "person", "he; she; they (HK)", "keoi5", "qú", "A person (亻) plus phonetic 巨 — everyday Cantonese third-person pronoun."],
  ["他", "亻", "person", "he; they (TW)", "taa1", "tā", "A person (亻) plus 也 — referring to another person."],
  ["叫", "口", "mouth", "call; be named", "giu3", "jiào", "A mouth (口) sending a sharp sound upward (丩) — calling out or naming."],
  ["可", "口", "mouth", "can; may; approve", "ho2", "kě", "A mouth (口) humming smoothly — giving a green light, 'able to'."],
  ["當", "田", "field", "ought; serve as", "dong1", "dāng", "A matched field (田) under a ridge (尚) — fitting right, of course."],
  ["打", "扌", "hand", "hit; make; dial", "daa2", "dǎ", "A hand (扌) driving a nail (丁) — an all-purpose action verb."],
  ["食", "食", "food", "to eat (HK)", "sik6", "shí", "A covered bowl brimming with grains — eating a meal."],
  ["吃", "口", "mouth", "to eat (TW)", "hek3", "chī", "A mouth (口) taking in nourishment (乞) — everyday Mandarin for eating."],
  ["九", "乙", "second", "nine", "gau2", "jiǔ", "A bent arm reaching all the way around — the highest single digit."],
  ["夠", "夕", "evening", "enough", "gau3", "gòu", "Many (多) paired with phonetic 句 — plenty enough to stop."],
  ["問", "口", "mouth", "to ask", "man6", "wèn", "A mouth (口) peeking through a doorway (門) — asking a question."],
  ["吻", "口", "mouth", "to kiss", "man5", "wěn", "A mouth (口) plus phonetic 勿 — lips meeting gently."],
  ["想", "心", "heart", "think; want; miss", "soeng2", "xiǎng", "Looking closely (相) with the heart (心) — picturing what you want."],
  ["去", "厶", "private", "to go; leave", "heoi3", "qù", "Stepping away from an open vessel — heading off somewhere."],
  ["看", "目", "eye", "look; watch; see", "hon3", "kàn", "A hand (手) shading the eye (目) — gazing out into the distance."],
  ["知", "矢", "arrow", "to know", "zi1", "zhī", "Words from the mouth (口) flying straight as an arrow (矢) — clear knowledge."],
  ["道", "辶", "walk", "way; road; say", "dou6", "dào", "A head (首) moving down a road (辶) — a path, principle, or way."],
  ["要", "襾", "cover", "want; need; will", "jiu3", "yào", "Hands at the waist — something essential that you want or need."],
  ["有", "月", "moon/meat", "have; there is", "jau5", "yǒu", "A hand holding a piece of meat (月) — having something in hand."],
  ["冇", "冂", "border", "not have (HK)", "mou5", "mǎo", "有 with its two inner strokes emptied out — literally 'nothing inside'."],
  ["沒", "氵", "water", "not have; sink", "mut6", "méi", "Water (氵) swirling over a diving hand (殳) — submerged, gone, not having."],
  ["個", "亻", "person", "general measure", "go3", "gè", "A person (亻) standing beside solid bamboo (固) — counting one unit."],
  ["點", "黑", "black", "dot; o'clock; how", "dim2", "diǎn", "A tiny ink drop (黑) plus phonetic 占 — a point, order, or 'how' in HK."],
  ["解", "角", "horn", "untie; explain", "gaai2", "jiě", "A knife (刀) parting an ox (牛) horn (角) — loosening a knot or explaining."],
  ["時", "日", "sun", "time; hour", "si4", "shí", "The sun (日) moving at a steady measure (寺) — passing time."],
  ["間", "門", "gate", "between; room", "gaan1", "jiān", "Sunlight (日) slipping through a double gate (門) — a space or interval."],
  ["今", "人", "person", "today; now", "gam1", "jīn", "A roof covering a mark — right here in the present moment."],
  ["天", "大", "big", "sky; day", "tin1", "tiān", "A line resting above a stretched-out person (大) — the sky overhead."],
  ["日", "日", "sun", "sun; day", "jat6", "rì", "A round sun with a bright core — one full turn of daylight."],
  ["明", "日", "sun", "bright; tomorrow", "ming4", "míng", "Sun (日) and moon (月) shining together — bright and clear."],
  ["家", "宀", "roof", "home; family", "gaa1", "jiā", "A pig (豕) kept safe under a roof (宀) — an ancient sign of a settled home."],
  ["屋", "尸", "body/shelter", "house; room", "uk1", "wū", "A shelter (尸) where people arrive to rest (至) — a house."],
  ["企", "人", "person", "stand; home (HK)", "kei5", "qǐ", "A person (人) standing tall on a foot (止) — standing upright; 屋企 is 'home'."],
  ["飯", "食", "food", "cooked rice; meal", "faan6", "fàn", "Food radical (食) plus phonetic 反 — a staple bowl of rice or meal."],
  ["麵", "麥", "wheat", "noodles; flour", "min6", "miàn", "Wheat (麥) milled fine (面) — flour turned into noodles or bread."],
  ["茶", "艹", "grass", "tea", "caa4", "chá", "Leaves (艹) gathered by a person (人) from a tree (木) — brewed tea."],
  ["水", "水", "water", "water", "seoi2", "shuǐ", "A flowing stream flanked by ripples — clear running water."],
  ["冰", "冫", "ice", "ice; iced", "bing1", "bīng", "Frost crystals (冫) freezing beside water (水) — solid ice."],
  ["凍", "冫", "ice", "cold; iced (HK)", "dung3", "dòng", "Ice radical (冫) chilling east (東) — cold or iced drinks in Hong Kong."],
  ["熱", "灬", "fire", "hot; warm", "jit6", "rè", "Fire dots (灬) burning underneath (埶) — radiating heat."],
  ["奶", "女", "woman", "milk", "naai5", "nǎi", "Woman (女) plus phonetic 乃 — milk, or grandma in Mandarin."],
  ["蛋", "虫", "insect", "egg", "daan6", "dàn", "A smooth oval shell — eggs of birds, ducks, or egg waffles."],
  ["雞", "隹", "short bird", "chicken", "gai1", "jī", "Short-tailed bird (隹) plus phonetic 奚 — a domestic chicken."],
  ["仔", "亻", "person", "small one; son", "zai2", "zǎi", "A person (亻) paired with child (子) — affectionate diminutive in Cantonese."],
  ["貓", "豸", "feline", "cat", "maau1", "māo", "Sleek creature (豸) calling 'miao' in the sprout field (苗) — a cat."],
  ["大", "大", "big", "big; large", "daai6", "dà", "A person spreading arms and legs wide — showing big size."],
  ["小", "小", "small", "small; little", "siu2", "xiǎo", "Three tiny grains separated — small and compact."],
  ["快", "忄", "heart", "fast; soon", "faai3", "kuài", "Heart (忄) bursting open like water (夬) — quick, brisk, or cheerful."],
  ["貴", "貝", "shell", "expensive; noble", "gwai3", "guì", "Valuable cowrie shells (貝) held carefully in two hands — costly or prized."],
  ["開", "門", "gate", "open; turn on", "hoi1", "kāi", "Two hands unlatching a bar across a double gate (門) — opening up."],
  ["心", "心", "heart", "heart; mind", "sam1", "xīn", "A beating heart sketched with three pulses — feelings and thoughts."],
  ["攰", "支", "branch", "tired (HK)", "gui6", "guì", "A branch/hand propped up with effort — everyday Cantonese for exhausted."],
  ["累", "糸", "silk", "tired; pile up", "leoi6", "lèi", "Field (田) tangled with silk cords (糸) — weighed down and tired."],
  ["餓", "食", "food", "hungry", "ngo6", "è", "Food (食) plus phonetic 我 — wanting something to eat."],
  ["辣", "辛", "bitter/spicy", "spicy; hot", "laat6", "là", "Pungent flavor (辛) bound tightly (束) — fiery chili heat."],
  ["喝", "口", "mouth", "to drink (TW)", "hot3", "hē", "A mouth (口) taking a cool gulp (曷) — drinking in Mandarin."],
  ["飲", "食", "food", "to drink (HK)", "jam2", "yǐn", "Food/drink (食) with an open yawning mouth (欠) — sipping a drink."],
  ["煮", "灬", "fire", "to cook; boil", "zyu2", "zhǔ", "Fire (灬) heating a pot below (者) — simmering or boiling food."],
  ["返", "辶", "walk", "return; go back", "faan1", "fǎn", "Road (辶) turning back (反) — heading home or returning."],
  ["回", "囗", "enclosure", "return; reply", "wui4", "huí", "A swirling spiral inside a frame — looping back where you started."],
  ["出", "凵", "open box", "go out; exit", "ceot1", "chū", "A foot stepping up and out of a doorway — going outward."],
  ["街", "行", "walk", "street", "gaai1", "jiē", "A crossroads (行) lined with stacked earth (圭) — a bustling street."],
  ["門", "門", "gate", "door; gate", "mun4", "mén", "Two swinging wooden leaves — an entrance or doorway."],
  ["車", "車", "cart", "vehicle; car; bus", "ce1", "chē", "A wheeled cart seen from above — any wheeled vehicle."],
  ["雨", "雨", "rain", "rain", "jyu5", "yǔ", "Raindrops falling from a cloud canopy — gentle or pouring rain."],
  ["落", "艹", "grass", "fall; drop; put in", "lok6", "luò", "Leaves (艹) and water (氵) drifting down — falling like rain or adding salt."],
  ["睡", "目", "eye", "to sleep", "seoi6", "shuì", "Eyelids (目) drooping downward (垂) — drifting off to sleep."],
  ["覺", "見", "see", "sleep; feel; wake", "gaau3", "jiào", "Seeing (見) beneath a cover — sensing things, or a deep nap."],
  ["瞓", "目", "eye", "to sleep (HK)", "fan3", "xùn", "Eyes (目) resting quietly (訓) — everyday Cantonese for sleeping."],
  ["聽", "耳", "ear", "to listen; hear", "teng1", "tīng", "An ear (耳), ten eyes, and one undivided heart (心) — truly listening."],
  ["笑", "竹", "bamboo", "laugh; smile", "siu3", "xiào", "Bending like breezy bamboo (竹) with crinkled eyes — smiling brightly."],
  ["玩", "玉", "jade", "to play", "waan2", "wán", "Polishing a jade bead (玉) in hand (元) — playing and having fun."],
  ["鍾", "金", "metal", "bell; concentrate", "zung1", "zhōng", "Metal (金) cast heavy (重) — a resonant bell, and in HK 鍾意 'to like'."],
  ["意", "心", "heart", "meaning; wish", "ji3", "yì", "A sound (音) held in the heart (心) — thought, intent, or affection."],
  ["謝", "言", "speech", "thank; decline", "ze6", "xiè", "Polite words (言) offered with poise (射) — expressing gratitude."],
  ["該", "言", "speech", "ought; please (HK)", "goi1", "gāi", "Speech (言) plus phonetic 亥 — 'should', and in HK 唔該 'please / thanks'."],
  ["對", "寸", "inch/hand", "right; toward; pair", "deoi3", "duì", "Balanced hand measure (寸) — matching, correct, or facing someone."],
  ["等", "竹", "bamboo", "to wait; rank", "dang2", "děng", "Bamboo slips (竹) stacked neatly at a hall (寺) — waiting in turn."],
  ["半", "十", "ten", "half", "bun3", "bàn", "Dividing an ox (牛) cleanly down the middle (八) — splitting in half."],
  ["四", "囗", "enclosure", "four", "sei3", "sì", "Four neat corners inside a box — the number four."],
];

export const characterData: ReadonlyMap<string, CharEntry> = new Map(
  RAW_ROWS.map(([char, radical, radicalMeaning, gloss, canto, mando, hint]) => [
    char,
    {
      char,
      radical,
      radicalMeaning,
      gloss,
      canto: { reading: canto, tone: cantoTone(canto) },
      mando: { reading: mando, tone: mandoTone(mando) },
      hint,
    },
  ]),
);

export function lookupChar(char: string): CharEntry | undefined {
  return characterData.get(char);
}
