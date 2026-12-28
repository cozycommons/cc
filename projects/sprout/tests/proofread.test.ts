import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { openPool } from "../frontend/src/table/openBites";
import { proofread, type Finding, type Rule } from "../scripts/proofread-curriculum";

const read = (path: string) => ({ name: path, data: JSON.parse(readFileSync(path, "utf8")) as unknown });
const cmn = (text: string, reading: string, english = text) => ({ lane: "mandarin", text, reading, english });
const yue = (text: string, reading: string, english = text) => ({ lane: "cantonese", text, reading, english });
const check = (...data: unknown[]) => proofread([{ name: "pack", data }]).findings;
const rules = (findings: Finding[]) => findings.map(({ rule }) => rule);

test("the content that ships has no errors", () => {
  const sources = [
    ...["src/data/open-bank.json", "src/data/phrase-packs.json", "tests/fixtures/curriculum.json", "tests/fixtures/bites.json"].map(read),
    { name: "starter bites", data: openPool },
  ];
  const { lines, findings } = proofread(sources);
  expect(lines).toBeGreaterThan(380);
  expect(findings.filter(({ severity }) => severity === "error")).toEqual([]);
  expect(new Set(rules(findings))).toEqual(new Set(["missing-audio"]));
});

const defects: [string, unknown[], Rule][] = [
  ["a missing syllable", [cmn("我要一個", "wǒ yào yí")], "count"],
  ["an extra syllable", [yue("唔該", "m4 goi1 saai3")], "count"],
  ["a phrase with an empty reading", [cmn("你好", "")], "missing-reading"],
  ["a Mandarin phrase that leaves its reading out", [{ language: { code: "zh-Hant-TW" }, phrases: [{ text: "我要一個", english: "I'd like one" }] }], "missing-reading"],
  ["a phrase with an English word that leaves its reading out", [{ lane: "mandarin", text: "我想去 Costco", english: "I want to go to Costco" }], "missing-reading"],
  ["the same phrase with no meaning either", [{ lane: "mandarin", text: "我想去 Costco" }], "missing-reading"],
  ["a Cantonese line that leaves its jyutping out", [{ canto_trad: "唔該", en: "Thanks" }], "missing-reading"],
  ["a sound pinyin does not have", [cmn("北京", "běi jīg")], "syllable"],
  ["an initial that cannot take its final", [cmn("風", "fōng")], "syllable"],
  ["tone numbers in pinyin", [cmn("你好", "ni3 hao3")], "syllable"],
  ["a jyutping tone out of range", [yue("你好", "nei5 hou7")], "syllable"],
  ["a sound jyutping does not have", [yue("你好", "nei5 xou2")], "syllable"],
  ["a tone mark on the wrong vowel", [cmn("好", "haǒ")], "tone-mark"],
  ["two tone marks", [cmn("好", "hǎǒ")], "tone-mark"],
  ["聽得懂 with a full dé", [cmn("我聽得懂", "wǒ tīng dé dǒng")], "de"],
  ["覺得 with a full dé", [cmn("我覺得很好", "wǒ jué dé hěn hǎo")], "de"],
  ["吃得 with a full dé", [cmn("吃得好飽", "chī dé hǎo bǎo")], "de"],
  ["得到 with a light de", [cmn("得到禮物", "de dào lǐ wù")], "de"],
  ["Yale spelling in Jyutping", [yue("月", "yut6")], "syllable"],
  ["看家人 read as guarding the house", [cmn("我回去看家人", "wǒ huí qù kān jiā rén")], "word-reading"],
  ["看家人 read as guarding the house in Cantonese", [yue("看家人", "hon1 gaa1 jan4")], "word-reading"],
  ["看家 read as seeing the family", [cmn("狗會看家", "gǒu huì kàn jiā")], "word-reading"],
  ["一 with the wrong tone change", [cmn("一個", "yì ge")], "yi"],
  ["一 in dictionary form in one line of many", [cmn("一杯茶", "yì bēi chá"), cmn("一份餅", "yí fèn bǐng"), cmn("一碗飯", "yī wǎn fàn")], "yi"],
  ["不 with the wrong tone change", [cmn("不好", "bú hǎo")], "bu"],
  ["one phrase with two readings", [cmn("謝謝", "xiè xie", "Thanks"), cmn("謝謝", "xiè xiè", "Thanks")], "reading-conflict"],
  ["one phrase with two meanings", [cmn("再見", "zài jiàn", "Goodbye"), cmn("再見！", "zài jiàn", "Hello")], "gloss-conflict"],
  ["a missing recording", [{ ...cmn("你好", "nǐ hǎo"), audio: null }], "missing-audio"],
  ["a choice that goes nowhere", [{ start: "a", nodes: [{ id: "a", choices: [{ next: "gone" }] }] }], "dialogue-link"],
  ["a start that does not exist", [{ start: "z", nodes: { a: { next: null } } }], "dialogue-link"],
  ["a node nobody can reach", [{ start: "a", nodes: [{ id: "a", next: null }, { id: "b", next: "a" }] }], "dialogue-unreachable"],
];
test.each(defects)("catches %s", (_, lines, rule) => {
  expect(new Set(rules(check(...lines)))).toEqual(new Set([rule]));
});

const fine: [string, unknown[]][] = [
  ["一 as spoken, counted, dated, last and repeated", [
    cmn("一杯", "yì bēi"), cmn("一個", "yí ge"), cmn("第一次", "dì yī cì"), cmn("一月", "yī yuè"), cmn("星期一", "xīng qí yī"), cmn("看一看", "kàn yi kàn"),
  ]],
  ["一 as a number between spoken lines", [
    cmn("一杯", "yì bēi"), cmn("一個", "yí ge"), cmn("一份", "yí fèn"), cmn("加一個", "jiā yí ge"), cmn("一加侖", "yì jiā lún"), cmn("送一份", "sòng yí fèn"),
    cmn("萬一下雨", "wàn yī xià yǔ"), cmn("一零一", "yī líng yī"), cmn("一加一", "yī jiā yī"), cmn("買一送一", "mǎi yī sòng yī"),
  ]],
  ["得到 after a verb", [cmn("找得到", "zhǎo de dào"), cmn("見得到", "jiàn de dào"), cmn("我感覺得到", "wǒ gǎn jué de dào")]],
  ["看 before home things", [cmn("去看家具", "qù kàn jiā jù"), cmn("狗會看家", "gǒu huì kān jiā")]],
  ["Taiwan and rare syllables", [cmn("懸崖", "xuán yái"), cmn("嗲", "diǎ")]],
  ["一 in dictionary form throughout", [cmn("一杯", "yī bēi"), cmn("一份", "yī fèn")]],
  ["得 in all three readings", [cmn("你得走了", "nǐ děi zǒu le"), cmn("得到", "dé dào"), cmn("聽得到", "tīng de dào")]],
  ["a light 不 and an r ending", [cmn("差不多", "chà bu duō"), cmn("這兒", "zhèr")]],
  ["Latin words, prices and English notes", [cmn("我用 LINE 付", "wǒ yòng LINE fù"), cmn("60 元", "liù shí yuán"), { lane: "mandarin", notes: [{ text: "Mandarin uses 說 here." }, { text: "你好 means hello." }, { text: "沒有訂位 means no reservation." }, { text: "Use “說”." }, { text: "Use “說”.", english: "A note" }] }]],
  ["a scene that picks its next step while it runs", [{ start: "a", nodes: { a: { choices: [{ next: "$later" }] }, b: { next: null } } }]],
  ["languages without these rules", [{ language: { code: "ja" }, text: "日本語", reading: "にほんご", english: "Japanese" }]],
];
test.each(fine)("accepts %s", (_, lines) => expect(check(...lines)).toEqual([]));

test("a named recording must be in the package", () => {
  const data = { ...cmn("你好", "nǐ hǎo"), audio: { path: "audio/none.mp3" } };
  expect(rules(proofread([{ name: "pack", data, root: "tests/fixtures" }]).findings)).toEqual(["missing-audio"]);
  expect(proofread([{ name: "pack", data: { ...data, audio: { path: "clip.json" } }, root: "tests/fixtures" }]).findings).toEqual([]);
});
