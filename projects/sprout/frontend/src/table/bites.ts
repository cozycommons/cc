import { hanOf, type BiteAudio, type BiteItem, type LaneType } from "../../../src/contracts/watch.ts";
import type { TableBiteSlot, TableDetail } from "../../../src/contracts/table.ts";
import { shuffled } from "../words/session";
import { dishOfDay, familyWeek, type Pool } from "./openBites";

export type Phrase = Extract<BiteItem, { kind: "cultural" }>["phrases"][number];

export const dishNames = ["Watch", "Culture", "Reply"] as const;

export const dishName = (slot: number, bite: BiteItem | undefined) =>
  slot === 1 && bite && bite.kind !== "clip" ? "Phrase" : dishNames[slot - 1];

export function feedPool(bites: readonly BiteItem[]): Pool {
  return [
    bites.filter((bite) => (bite.kind === "clip" || bite.kind === "cultural") && bite.kidSafe),
    bites.filter((bite) => bite.kind === "cultural" || bite.kind === "tone_pair"),
    bites.filter((bite) => bite.kind === "speak"),
  ];
}

interface Diner {
  feed: Pool;
  open: Pool;
  lane: LaneType;
  kids: boolean;
  day: string;
  seed: string;
  prefer?: readonly string[];
}

function pick(slot: number, { feed, lane, kids, day, seed, prefer = [] }: Diner, taken: readonly string[]): BiteItem {
  const wanted = (bite: BiteItem) => bite.patternTags.some((tag) => prefer.includes(tag));
  const shared = feed[slot - 1].filter((bite) => bite.lane === lane && (!kids || bite.kidSafe) && !taken.includes(bite.id));
  const clips = slot === 1 ? shared.filter((bite) => bite.kind === "clip") : [];
  const choices = shuffled(clips.length > 0 ? clips : shared, `${seed} ${slot}`);
  return choices.find(wanted) ?? choices[0] ?? familyWeek[lane][slot - 1].find(wanted) ?? dishOfDay(slot, lane, day);
}

export function proposeDishes(diner: Diner): TableBiteSlot[] {
  const taken: string[] = [];
  return [1, 2, 3].map((slot) => {
    const bite = pick(slot, diner, taken);
    taken.push(bite.id);
    return { slot, biteId: bite.id, title: bite.title };
  });
}

export function dishFor(dish: TableBiteSlot, diner: Diner): { bite: BiteItem; substituted: boolean } {
  const found = [...diner.feed, ...diner.open].flat().find((bite) => bite.id === dish.biteId);
  if (found && (!diner.kids || found.kidSafe)) return { bite: found, substituted: false };
  return { bite: dishOfDay(dish.slot, diner.lane, diner.day), substituted: true };
}

export interface Option {
  id: string;
  text: string;
  reading: string;
  english: string;
  audio: BiteAudio | null;
  correct: boolean;
}

export type Step =
  | { type: "watch" }
  | { type: "learn"; phrase: Phrase }
  | {
      type: "choose";
      ask: "meaning" | "blank" | "recall" | "reply";
      prompt: string;
      phrase: Phrase;
      cue: Phrase | null;
      options: Option[];
    }
  | { type: "say"; phrase: Phrase; cue: Phrase | null };

export const readingOf = (phrase: Phrase) => phrase.syllables.map((syllable) => syllable.reading).join(" ");

const optionOf = (phrase: Phrase, correct: boolean): Option => ({
  id: phrase.id,
  text: phrase.text,
  reading: readingOf(phrase),
  english: phrase.english,
  audio: phrase.audio,
  correct,
});

function options(answer: Phrase, others: readonly Phrase[], seed: string): Option[] {
  const seen = new Set([answer.english]);
  const wrong = shuffled(others, seed).filter((other) => !seen.has(other.english) && seen.add(other.english));
  return shuffled([optionOf(answer, true), ...wrong.slice(0, 2).map((p, i) => ({ ...optionOf(p, false), id: `${p.id}-${i}` }))], seed);
}

function blankStep(answer: Phrase, others: readonly Phrase[], seed: string): Step[] {
  const hidden = shuffled(answer.syllables, seed)[0];
  const rest = others
    .flatMap((other) => other.syllables)
    .filter((syllable) => !hanOf(answer.text).includes(syllable.char));
  const unique = [...new Map(rest.map((syllable) => [syllable.char, syllable])).values()];
  const choices = shuffled(unique, seed).slice(0, 2);
  if (!hidden || choices.length === 0) return [];
  return [
    {
      type: "choose",
      ask: "blank",
      prompt: answer.text.replace(hidden.char, "＿"),
      phrase: answer,
      cue: null,
      options: shuffled(
        [hidden, ...choices].map((syllable, i) => ({
          id: `${syllable.char}-${i}`,
          text: syllable.char,
          reading: syllable.reading,
          english: "",
          audio: null,
          correct: syllable === hidden,
        })),
        seed,
      ),
    },
  ];
}

export function stepsFor(bite: BiteItem, lines: readonly Phrase[], pool: Pool): Step[] {
  const others = pool
    .flat()
    .filter((other) => other.lane === bite.lane && other.id !== bite.id)
    .flatMap((other) => (other.kind === "clip" ? [] : other.phrases.map((p) => ({ ...p, id: `${other.id}-${p.id}` }))));
  const meaning = (phrase: Phrase, own: readonly Phrase[], cue: Phrase | null = null): Step => ({
    type: "choose",
    ask: "meaning",
    prompt: "What does it mean?",
    phrase,
    cue,
    options: options(phrase, [...own.filter((p) => p.id !== phrase.id), ...others], `${bite.id} ${phrase.id}`),
  });

  if (bite.kind === "clip") {
    return [{ type: "watch" }, ...lines.slice(0, 2).map((line) => meaning(line, lines))];
  }
  if (bite.kind === "tone_pair") return bite.phrases.map((phrase) => meaning(phrase, bite.phrases));
  if (bite.kind === "cultural") {
    return bite.phrases.slice(0, 3).flatMap((phrase): Step[] => [{ type: "learn", phrase }, meaning(phrase, bite.phrases)]);
  }

  const turn = (role: "partner" | "learner") =>
    bite.phrases.find((p) => p.id === bite.turns.find((t) => t.role === role)?.phraseId) ?? null;
  const cue = turn("partner");
  const answer = turn("learner") ?? bite.phrases[bite.phrases.length - 1];
  const distractors = [...bite.phrases.filter((p) => p.id !== answer.id), ...others];
  const choose = (ask: "recall" | "reply", prompt: string): Step => ({
    type: "choose",
    ask,
    prompt,
    phrase: answer,
    cue: ask === "reply" ? cue : null,
    options: options(answer, distractors, `${bite.id} ${ask}`),
  });
  return [
    { type: "learn", phrase: answer },
    ...blankStep(answer, distractors, bite.id),
    choose("recall", `How do you say "${answer.english}"`),
    ...(cue ? [choose("reply", "Pick your reply")] : []),
    { type: "say", phrase: answer, cue },
  ];
}

export function scoreOf(steps: readonly Step[], answers: Readonly<Record<number, string>>): number | null {
  const graded = steps.flatMap((step, i) =>
    step.type === "choose" ? [step.options.some((option) => option.correct && option.id === answers[i])] : [],
  );
  return graded.length === 0 ? null : graded.filter(Boolean).length / graded.length;
}

export function receipt(table: TableDetail, userId: string | null): string {
  const done = (id: string) => table.completions.filter((entry) => entry.userId === id).length;
  const me = table.members.find((member) => member.userId === userId);
  const mine = table.bites.map(
    (dish) => `${table.completions.some((c) => c.userId === userId && c.slot === dish.slot) ? "✅" : "▫️"} ${dish.title}`,
  );
  const others = table.members.filter((member) => member !== me).map((member) => `${member.displayName} ${done(member.userId)}/3`);
  return [
    `🌱 ${table.name} · ${table.day}`,
    `${me?.displayName ?? "I"} finished ${done(userId ?? "")} of 3 bites`,
    ...mine,
    ...(others.length > 0 ? [`With family: ${others.join(", ")}`] : []),
  ].join("\n");
}
