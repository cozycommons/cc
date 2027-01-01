import { expect, test } from "vitest";
import bank from "../src/data/open-bank.json";
import phrasePacks from "../src/data/phrase-packs.json";

const sentences = [
  ...bank.bridge_pairs.flatMap((pair) => [
    { id: pair.id, text: pair.canto_trad, reading: pair.canto_jyutping, units: pair.canto_units, tones: pair.canto_tones },
    { id: pair.id, text: pair.mando_trad, reading: pair.mando_pinyin, units: pair.mando_units, tones: pair.mando_tones },
  ]),
  ...[...bank.ear_ladder.cantonese, ...bank.ear_ladder.mandarin].map((line) => ({
    id: line.id, text: line.hanzi, reading: line.reading, units: line.units, tones: null,
  })),
];

test("every sentence, reading, syllable and tone shape agree", () => {
  for (const { id, text, reading, units, tones } of sentences) {
    const spoken = units.filter(([, sound]) => sound);
    expect(units.map(([char]) => char).join(""), id).toBe(text);
    expect(spoken.map(([, sound]) => sound).join(" "), id).toBe(reading);
    if (tones) expect(tones.map((tone) => [tone.char, tone.reading]), id).toEqual(spoken);
  }
});

test("the comparison pieces spell out both sentences", () => {
  for (const pair of bank.bridge_pairs) {
    expect(pair.bridge_diff.map((part) => part.canto).join(""), pair.id).toBe(pair.canto_trad);
    expect(pair.bridge_diff.map((part) => part.mando).join(""), pair.id).toBe(pair.mando_trad);
  }
});

test("Mandarin readings show 不 as spoken before a falling tone", () => {
  const falling = /[àèìòùǜ]/;
  for (const { id, units } of sentences) {
    units.forEach(([char, sound], index) => {
      const next = units[index + 1]?.[1] ?? "";
      if (char === "不" && sound.startsWith("b") && !/\d/.test(sound)) expect(sound, id).toBe(falling.test(next) ? "bú" : "bù");
    });
  }
});

test("phrase packs carry the same sentences as the open bank", () => {
  const pairs = new Map(bank.bridge_pairs.map((pair) => [pair.id, pair]));
  for (const item of phrasePacks.packs.flatMap((pack) => pack.items)) expect(item).toEqual(pairs.get(item.id));
});
