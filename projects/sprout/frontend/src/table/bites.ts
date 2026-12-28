import { hanOf, type BiteAudio, type BiteItem, type LaneType } from "../../../src/contracts/watch.ts";
import type { TableBiteSlot, TableDetail } from "../../../src/contracts/table.ts";
import { hasStarterContent, isScored, type StarterLanguage } from "../languages";
import { shuffled } from "../words/session";
import { dishesFrom, dishOfDay, type Pool } from "./openBites";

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
  /** Patterns the starting check says the learner knows. They come up only when nothing else is left. */
  known?: readonly string[];
  /** Words from the stories the learner has finished. A bite that uses one again comes before the others. */
  met?: readonly string[];
  /** The last day each bite was played. */
  seen?: ReadonlyMap<string, string>;
  /** Bites already played come first, the one played longest ago at the front. */
  oldFirst?: boolean;
}

/** Unseen bites first, then the ones played longest ago. Today's own plays do not count, so another device picks the same bites. */
function pick(slot: number, diner: Diner, taken: readonly BiteItem[]): BiteItem | undefined {
  const { feed, lane, kids, day, seed, prefer = [], known = [], met = [], seen, oldFirst = false } = diner;
  const free = (bite: BiteItem) => bite.lane === lane && (!kids || bite.kidSafe) && !taken.some(({ id }) => id === bite.id);
  const lastPlayed = (bite: BiteItem) => {
    const last = seen?.get(bite.id) ?? "";
    return last < day ? last : "";
  };
  const shared = shuffled(feed[slot - 1].filter(free), `${seed} ${slot}`);
  const clips = slot === 1 ? shared.filter((bite) => bite.kind === "clip") : [];
  const starters = dishesFrom(slot, lane, day).filter(free);
  const all = [...shared, ...starters];
  const oldest = all.map(lastPlayed).sort()[0];
  const isKnown = (bite: BiteItem) => bite.patternTags.some((tag) => known.includes(tag));
  const unseen = [clips, shared, starters].map((bites) => bites.filter((bite) => !lastPlayed(bite)));
  const choices =
    unseen.map((bites) => bites.filter((bite) => !isKnown(bite))).find((bites) => bites.length > 0) ??
    unseen.find((bites) => bites.length > 0) ??
    all.filter((bite) => lastPlayed(bite) === oldest);
  const played = oldFirst ? all.filter(lastPlayed).sort((a, b) => lastPlayed(a).localeCompare(lastPlayed(b))) : [];
  if (played.length > 0) return played[0];
  const before = taken[taken.length - 1]?.kind;
  // One character turns up inside other words, so it says nothing about this one.
  const usesAgain = (bite: BiteItem) =>
    bite.kind !== "clip" && bite.phrases.some(({ text }) => met.some((word) => word.length > 1 && text.includes(word)));
  return (
    choices.find(usesAgain) ??
    choices.find((bite) => bite.patternTags.some((tag) => prefer.includes(tag))) ??
    choices.find((bite) => bite.kind !== before) ??
    choices[0] ??
    (hasStarterContent(lane) ? dishOfDay(slot, lane, day) : undefined)
  );
}

/** Three bites, or fewer when the feed lacks a kind and the language has no starter bites. */
export function proposeDishes(diner: Diner): TableBiteSlot[] {
  const taken: BiteItem[] = [];
  return [1, 2, 3].flatMap((slot) => {
    const bite = pick(slot, diner, taken);
    if (!bite) return [];
    taken.push(bite);
    return [{ slot, biteId: bite.id, title: bite.title }];
  });
}

export function dishFor(dish: TableBiteSlot, diner: Diner & { lane: StarterLanguage }): { bite: BiteItem; substituted: boolean } {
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
  const recallPrompt = (phrase: Phrase) => `How do you say "${phrase.english}"`;
  /** Asks for the meaning, then for the phrase, in turn, so the same exercise never comes twice in a row. */
  const quiz = (phrase: Phrase, i: number, own: readonly Phrase[]): Step => ({
    type: "choose",
    ask: i % 2 === 0 ? "meaning" : "recall",
    prompt: i % 2 === 0 ? "What does it mean?" : recallPrompt(phrase),
    phrase,
    cue: null,
    options: options(phrase, [...own.filter((p) => p.id !== phrase.id), ...others], `${bite.id} ${phrase.id}`),
  });

  if (bite.kind === "clip") {
    return [{ type: "watch" }, ...lines.slice(0, 2).map((line, i) => quiz(line, i, lines))];
  }
  if (bite.kind === "tone_pair") return bite.phrases.map((phrase, i) => quiz(phrase, i, bite.phrases));
  if (bite.kind === "cultural") {
    return bite.phrases.slice(0, 3).flatMap((phrase, i): Step[] => [{ type: "learn", phrase }, quiz(phrase, i, bite.phrases)]);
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
    choose("recall", recallPrompt(answer)),
    ...(cue ? [choose("reply", "Pick your reply")] : []),
    ...(isScored(bite.lane) ? [{ type: "say" as const, phrase: answer, cue }] : []),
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
