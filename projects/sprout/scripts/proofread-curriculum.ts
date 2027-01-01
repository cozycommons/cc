// Checks the text, readings, audio and dialogue links in any Sprout content file, open or private.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { hanOf, toneless } from "../src/contracts/watch.ts";
import { getLanguage, languageFromTag, toneOfReading, usesScript, type LanguageId } from "../src/languages.ts";
import { problems } from "./contracts.ts";

export type Rule =
  | "schema" | "script" | "count" | "missing-reading" | "syllable" | "tone-mark" | "yi" | "bu" | "de" | "word-reading" | "reading-conflict" | "gloss-conflict"
  | "missing-audio" | "dialogue-link" | "dialogue-unreachable";
export interface Finding { rule: Rule; severity: "error" | "warning"; at: string; message: string }
export interface Source { name: string; data: unknown; root?: string }

/** "other" is a language the registry does not have, which is left alone. */
type Language = LanguageId | "other";
const [cmn, yue] = ["mandarin", "cantonese"] as const;
interface Line { at: string; language: Language; text: string; reading: string; gloss: string }
type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const wide = "a e ai ao ou an en ang eng ong u uo ui uan un";
const front = "i ia ie iao iu ian in iang ing iong u ue uan un";
const finals: Record<string, string> = {
  "": "a o e ai ei ao ou an en ang eng er yi ya ye yao you yai yan yin yang ying yo yong wu wa wo wai wei wan wen wang weng yu yue yuan yun ng m hm",
  b: "a o ai ei ao an en ang eng i ie iao ian in ing u", p: "a o ai ei ao ou an en ang eng i ie iao ian in ing u",
  m: "a o e ai ei ao ou an en ang eng i ie iao iu ian in ing u", f: "a o ei ou an en ang eng u",
  d: `${wide} ei i ia ie iao iu ian ing`, t: "a e ai ao ou an ang eng ong i ie iao ian ing u uo ui uan un",
  n: "a e ai ei ao ou an en ang eng ong i ie iao iu ian in iang ing u uo uan ü üe",
  l: "a o e ai ei ao ou an ang eng ong i ia ie iao iu ian in iang ing u uo uan un ü üe",
  g: `${wide} ei ua uai uang`, k: `${wide} ua uai uang`, h: `${wide} ei ua uai uang`, j: front, q: front, x: front,
  zh: `${wide} ei i ua uai uang`, ch: `${wide} i ua uai uang`, sh: "a e ai ei ao ou an en ang eng i u uo ui uan un ua uai uang",
  r: "e ao ou an en ang eng ong i u uo ui uan un", z: `${wide} ei i`, c: `${wide} i`, s: `${wide} i`,
};
const pinyin = new Set(Object.entries(finals).flatMap(([initial, ends]) => ends.split(" ").map((end) => initial + end)));
const jyutping =
  /^(?:(?:ng|gw|kw|[bpmfdtnlgkhwzcsj])?(?:a(?:a?[iumnptk]|a?ng|a)?|e(?:[iumnptk]|ng)?|i(?:[umnptk]|ng)?|o(?:[iunt]|ng|k)?|oe(?:ng|k|t)?|eo[int]|u(?:[int]|ng|k)?|yu[nt]?)|h?m|h?ng)(?<!^yu[nt]?)[1-6]$/;

const toneOf = (reading: string) => toneOfReading(cmn, reading);

function pinyinProblem(syllable: string): [Rule, string] | null {
  const plain = toneless(syllable);
  if (/\d/.test(syllable) || !(pinyin.has(plain) || (plain.endsWith("r") && pinyin.has(plain.slice(0, -1))))) {
    return ["syllable", `${syllable} is not a pinyin syllable`];
  }
  const marked = [...syllable].map((letter) => toneOf(letter) !== 5);
  const count = marked.filter(Boolean).length;
  if (count === 0 || !/[aeiouü]/.test(plain)) return null;
  const vowel = [/a/, /e/, /ou/].map((pattern) => plain.search(pattern)).find((found) => found >= 0) ?? plain.search(/[iouü](?!.*[iouü])/);
  return count > 1 || !marked[vowel] ? ["tone-mark", `The tone mark in ${syllable} is on the wrong letter`] : null;
}

/** Words whose reading is often picked from the wrong entry. `at` is the character in question. */
const words: { language: Language; pattern: RegExp; at: number; readings: string[]; rule: Rule }[] = [
  { language: cmn, pattern: /[聽听覺觉吃喝看說说講讲做寫写走跑記记認认懂捨舍曉晓來来顯显懶懒拿買买睡過过]得/g, at: 1, readings: ["de"], rule: "de" },
  { language: cmn, pattern: /(?<![聽听覺觉吃喝看說说講讲做寫写走跑記记認认懂來来拿買买睡過过找見见用碰摸聞闻等趕赶學学抓])得到|獲得|获得|取得/g, at: -1, readings: ["dé"], rule: "de" },
  { language: cmn, pattern: /看家人/g, at: 0, readings: ["kàn"], rule: "word-reading" },
  { language: yue, pattern: /看家人/g, at: 0, readings: ["hon3"], rule: "word-reading" },
  { language: cmn, pattern: /看(?:家(?![人具長长裡里裏事])|守|護|护|管)/g, at: 0, readings: ["kān"], rule: "word-reading" },
  { language: cmn, pattern: /[還还](?=[有是沒没])/g, at: 0, readings: ["hái"], rule: "word-reading" },
  { language: cmn, pattern: /銀行|银行/g, at: 1, readings: ["háng"], rule: "word-reading" },
  { language: cmn, pattern: /睡覺|睡觉/g, at: 1, readings: ["jiào"], rule: "word-reading" },
  { language: cmn, pattern: /覺得|觉得/g, at: 0, readings: ["jué"], rule: "word-reading" },
];

const lineKeys = [
  ["canto_trad", "canto_jyutping", yue], ["canto", "canto_jyutping", yue], ["mando_trad", "mando_pinyin", cmn],
  ["mando", "mando_pinyin", cmn], ["h", "p", cmn], ["h", "j", yue], ["text", "reading", null], ["hanzi", "reading", null],
  ["word", "reading", null], ["label", "reading", null],
] as const;

function languageOf(value: unknown): Language | null {
  const code = str(isFields(value) ? value.code : value).toLowerCase();
  return code ? (languageFromTag(code) ?? "other") : null;
}

/** Its readings are syllables, one per character. */
const isChinese = (language: Language) => language !== "other" && getLanguage(language).script === "Hant";
const guess = (reading: string): Language => (/[a-z][1-6]\b/.test(reading) ? yue : cmn);

export function proofread(sources: readonly Source[]) {
  const findings: Finding[] = [];
  const lines: Line[] = [];
  const report = (rule: Rule, at: string, message: string, severity: Finding["severity"] = "error") =>
    void findings.push({ rule, severity, at, message });

  function readDialogue(value: Fields, at: string) {
    const entries: [string, unknown][] = Array.isArray(value.nodes)
      ? value.nodes.map((node) => [str(isFields(node) ? node.id : ""), node])
      : Object.entries(value.nodes as Fields);
    const targets = new Map(entries.map(([id, node]) => {
      const choices = isFields(node) && Array.isArray(node.choices) ? node.choices.filter(isFields) : [];
      return [id, [isFields(node) ? str(node.next) : "", ...choices.map((choice) => str(choice.next))].filter(Boolean)];
    }));
    const start = str(value.start);
    if (!targets.has(start)) report("dialogue-link", at, `start points at ${start || "nothing"}, which is not a node`);
    // A next that starts with $ is chosen while the scene runs, so any node may follow.
    const open = [...targets.values()].flat().some((next) => next.startsWith("$"));
    for (const [id, nexts] of targets) {
      for (const next of nexts) if (!next.startsWith("$") && !targets.has(next)) report("dialogue-link", `${at} ${id}`, `next points at ${next}, which is not a node`);
    }
    const reached = new Set([start]);
    for (const id of reached) for (const next of targets.get(id) ?? []) reached.add(next);
    if (!open && targets.has(start)) for (const id of targets.keys()) if (!reached.has(id)) report("dialogue-unreachable", `${at} ${id}`, "No choice leads to this node", "warning");
  }

  function visit(value: unknown, at: string, inherited: Language | null, source: Source) {
    if (Array.isArray(value)) return value.forEach((item, i) => visit(item, `${at}[${str(isFields(item) ? item.id : "") || i}]`, inherited, source));
    if (!isFields(value)) return;
    const language = languageOf(value.lane) ?? languageOf(value.language) ?? inherited;
    const list = (item: unknown, key: string) => (isFields(item) && Array.isArray(item[key]) ? item[key].filter(isFields) : []);
    const syllables = [value, ...list(value, "words")].flatMap((word) => list(word, "syllables")).map(({ reading }) => str(reading)).join(" ");
    const gloss = str(value.english) || str(value.en) || str(value.gloss);
    const unread = new Set<string>();
    for (const [textKey, readingKey, fixed] of lineKeys) {
      const [text, reading] = [str(value[textKey]), str(value[readingKey]) || (textKey === "text" ? syllables : "")];
      const spoken = fixed ?? language ?? guess(reading);
      if (language && language !== "other" && !isChinese(language) && !fixed && textKey !== "label" && text && gloss) {
        if (!usesScript(language, text) || hanOf(text)) report("script", at, `${text} is not written in ${getLanguage(language).label}`);
        else if (!reading && getLanguage(language).readingSystem !== "none") unread.add(text);
        lines.push({ at, text, reading, language, gloss });
        continue;
      }
      if (!hanOf(text)) continue;
      if (reading) lines.push({ at, text, reading, language: spoken, gloss });
      // Text with a meaning, or in a named language, is there to be learned. A bare label or an English note that quotes some is not.
      const note = /\b[a-z]{2,}\s+[a-z]{2,}\b|[a-z] ?["“‘']\p{Script=Han}|\p{Script=Han}["”’'] ?[a-z]/u.test(text) || (text.match(/[A-Za-z]+/g) ?? []).length > hanOf(text).length;
      const taught = readingKey in value || (textKey !== "label" && !note && (gloss || (language && readingKey === "reading")));
      const readElsewhere = lineKeys.some(([other, key]) => other === textKey && str(value[key]));
      if (!reading && !readElsewhere && taught && spoken !== "other") unread.add(text);
    }
    for (const text of unread) report("missing-reading", at, `${text} has no reading`);
    for (const [key, item] of Object.entries(value)) {
      if (!/^audio(?:_\w+)?$/.test(key) || Array.isArray(item)) continue;
      const path = str(item) || (isFields(item) ? str(item.path) || str(isFields(item.ref) ? item.ref.path : "") : "");
      if (!path) report("missing-audio", `${at}.${key}`, "No recording", "warning");
      else if (source.root && !existsSync(join(source.root, path))) report("missing-audio", `${at}.${key}`, `${path} is not in the package`);
    }
    if ("start" in value && typeof value.nodes === "object" && value.nodes !== null) readDialogue(value, at);
    for (const [key, item] of Object.entries(value)) visit(item, `${at}.${key}`, language, source);
  }

  for (const source of sources) {
    if (isFields(source.data) && "phrasePacks" in source.data && "arcs" in source.data) {
      for (const problem of problems("curriculum", source.data)) report("schema", source.name, problem);
    }
    visit(source.data, source.name, null, source);
  }

  const sandhi: Record<"yi" | "bu", { at: string; spoken: boolean }[]> = { yi: [], bu: [] };
  function readSandhi({ at, text }: Line, chars: string[], readings: string[]) {
    const places = [...text].flatMap((char, place) => (hanOf(char) ? [place] : []));
    chars.forEach((char, i) => {
      if (char !== "一" && char !== "不") return;
      const [rule, sound] = char === "一" ? (["yi", "yi"] as const) : (["bu", "bu"] as const);
      const [before, after] = [chars[i - 1] ?? "", places[i + 1] === places[i] + 1 ? chars[i + 1] : ""];
      if (toneless(readings[i]) !== sound || (before && before === after)) return;
      const citation = char === "一" ? 1 : 4;
      const tone = toneOf(readings[i]);
      const next = after ? (/[個个]/.test(after) ? 4 : toneOf(readings[i + 1])) : 0;
      const counting = char === "一" && (/[第十期拜週周統统唯之初零百]/.test(before) || (/[萬万]/.test(before) && !/[一二三四五六七八九十百千兩两]/.test(chars[i - 2] ?? "")) || /[月號号二三四五六七八九十零]/.test(after) || (/[加減减乘送]/.test(after) && /[一二三四五六七八九十兩两幾几]/.test(chars[i + 2] ?? "")));
      if (next === 5 || (char === "不" && tone === 5) || (char === "一" && /[樓楼年班級级]/.test(after))) return;
      const spoken = next === 0 || counting ? citation : next === 4 ? 2 : 4;
      if (tone !== spoken && tone !== citation) return report(rule, at, `${char} in ${text} is read ${readings[i]}`);
      if (spoken !== citation) sandhi[rule].push({ at, spoken: tone === spoken });
    });
  }

  for (const line of lines) {
    const { at, language, text, reading } = line;
    if (!isChinese(language)) continue;
    const latin = new Set(text.toLowerCase().match(/[a-z]+/g) ?? []);
    const readings = reading.normalize("NFC").toLowerCase().split(/[^\p{L}\p{M}\d]+/u).filter((part) => part && !latin.has(part));
    let chars = Array.from(hanOf(text));
    if (chars.length > readings.length) chars = chars.filter((char, i) => !(/[兒儿]/.test(char) && i > 0 && !/^[eéěè]r$/.test(readings[i] ?? "")));
    for (const syllable of readings) {
      const problem = language === cmn ? pinyinProblem(syllable) : jyutping.test(syllable) ? null : (["syllable", `${syllable} is not a jyutping syllable`] as const);
      if (problem) report(problem[0], at, `${problem[1]} (${text})`);
    }
    if (chars.length !== readings.length) {
      if (!/\d/.test(text)) report("count", at, `${text} has ${chars.length} characters and ${readings.length} syllables: ${reading}`);
      continue;
    }
    const han = chars.join("");
    for (const word of words) {
      if (word.language !== language) continue;
      for (const match of han.matchAll(word.pattern)) {
        const place = match.index + (word.at < 0 ? match[0].indexOf("得") : word.at);
        if (!word.readings.includes(readings[place])) {
          report(word.rule, at, `${han[place]} in ${match[0]} should be ${word.readings.join(" or ")}, not ${readings[place]} (${text})`);
        }
      }
    }
    if (language === cmn) readSandhi(line, chars, readings);
  }

  for (const [rule, found] of Object.entries(sandhi) as ["yi" | "bu", { at: string; spoken: boolean }[]][]) {
    const spoken = found.filter((entry) => entry.spoken).length;
    if (spoken === 0 || spoken === found.length) continue;
    const usual = spoken * 2 >= found.length;
    const [kept, other] = usual ? ["as spoken", "in dictionary form"] : ["in dictionary form", "as spoken"];
    for (const entry of found) if (entry.spoken !== usual) report(rule, entry.at, `${rule === "yi" ? "一" : "不"} is ${other} here but ${kept} in most lines`);
  }

  const plain = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{M}\d]+/gu, " ").trim();
  const sameText = Map.groupBy(lines.filter((line) => hanOf(line.text).length > 1 || (line.language !== "other" && !isChinese(line.language))), (line) => `${line.language} ${hanOf(line.text) || plain(line.text)}`);
  for (const group of sameText.values()) {
    for (const [rule, key, severity] of [["reading-conflict", "reading", "error"], ["gloss-conflict", "gloss", "warning"]] as const) {
      const seen = new Map<string, Line>();
      for (const line of group) if (line[key] && !seen.has(plain(line[key]))) seen.set(plain(line[key]), line);
      const [first, ...rest] = seen.values();
      for (const line of rest) report(rule, line.at, `${line.text} is "${line[key]}" here and "${first[key]}" at ${first.at}`, severity);
    }
  }
  return { lines: lines.length, findings };
}

function main(args: string[]): number {
  const { values: { root, quiet }, positionals: files } =
    parseArgs({ args, allowPositionals: true, options: { root: { type: "string" }, quiet: { type: "boolean" } } });
  if (files.length === 0) throw new Error("Usage: npm run proofread -- [--root <folder with the audio>] [--quiet] <file.json...>");
  const { lines, findings } = proofread(files.map((name) => ({ name, data: JSON.parse(readFileSync(name, "utf8")) as unknown, root })));
  if (!quiet) for (const { severity, rule, at, message } of findings) console.log(`${severity} ${rule} ${at}\n  ${message}`);
  const errors = findings.filter(({ severity }) => severity === "error").length;
  const counts = Object.fromEntries([...Map.groupBy(findings, ({ rule }) => rule)].map(([rule, found]) => [rule, found.length]));
  console.log(JSON.stringify({ files: files.length, lines, errors, warnings: findings.length - errors, counts }));
  return errors === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
