import { z } from "zod";
import { Lane, MemberPath, Slug } from "./watch.ts";

export const CURRICULUM_FILE = "curriculum.json";

const Title = z.string().trim().min(1).max(160);
/** Progress is saved as `<curriculum>/<lesson>`, which the API caps at 128 characters. */
const ProgressSlug = Slug.max(63);
const Prose = z.string().trim().max(1000);

export const CurriculumLanguage = z.strictObject({
  code: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/).describe("BCP 47, such as yue-Hant-HK, ja or es-MX."),
  name: Title,
  reading: z.enum(["jyutping", "pinyin", "kana", "romaji", "romaja", "none"]),
  speech: z.strictObject({ lane: Lane }).optional().describe("The scorer to speak with. Leave out when Sprout cannot score the language, and lessons hide speaking checks."),
});

export const CurriculumPhrase = z.strictObject({
  id: Slug,
  text: z.string().trim().min(1).max(300),
  reading: z.string().trim().max(600).default("").describe("One reading per character for jyutping and pinyin."),
  english: z.string().trim().min(1).max(500),
  audio: z.strictObject({ path: MemberPath, durationMs: z.int().positive() }).nullable(),
});
export type CurriculumPhrase = z.infer<typeof CurriculumPhrase>;

const PhrasePack = z.strictObject({ id: Slug, title: Title, note: Prose.optional(), phrases: z.array(CurriculumPhrase).min(1).max(60) });

const DialogueNode = z.strictObject({
  id: Slug, speaker: Slug, line: CurriculumPhrase,
  choices: z.array(z.strictObject({ line: CurriculumPhrase, next: Slug })).max(6).default([]).describe("What the learner can answer. Leave empty to go straight to next."),
  next: Slug.nullable().default(null).describe("Null with no choices ends the dialogue."),
});

export const CurriculumDialogue = z.strictObject({ id: Slug, title: Title, start: Slug, nodes: z.array(DialogueNode).min(1).max(80) });
export type CurriculumDialogue = z.infer<typeof CurriculumDialogue>;

export const CurriculumRoleplay = z.strictObject({
  id: Slug, title: Title, scene: Prose,
  learner: Slug.describe("The character the learner plays."),
  turns: z.array(z.strictObject({ speaker: Slug, line: CurriculumPhrase, hint: Prose.optional() })).min(2).max(40),
});
export type CurriculumRoleplay = z.infer<typeof CurriculumRoleplay>;

const Lesson = z.strictObject({
  id: ProgressSlug, title: Title, intro: Prose, minutes: z.int().min(1).max(60),
  steps: z.array(z.strictObject({ kind: z.enum(["phrases", "dialogue", "roleplay"]), ref: Slug })).min(1).max(12),
});

export const CurriculumManifest = z
  .strictObject({
    version: z.literal(1),
    id: ProgressSlug,
    title: Title,
    license: z.string().trim().min(1).max(300),
    language: CurriculumLanguage,
    characters: z.array(z.strictObject({ id: Slug, name: Title, about: Prose })).max(60),
    arcs: z.array(z.strictObject({ id: Slug, title: Title, goal: Prose, lessonIds: z.array(Slug).min(1).max(60) })).min(1).max(60),
    lessons: z.array(Lesson).min(1).max(400),
    phrasePacks: z.array(PhrasePack).max(400),
    dialogues: z.array(CurriculumDialogue).max(400),
    roleplays: z.array(CurriculumRoleplay).max(400),
  })
  .superRefine((pack, ctx) => {
    const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const ids = (path: (string | number)[], items: readonly { id: string }[]) => {
      const seen = new Set(items.map((item) => item.id));
      if (seen.size !== items.length) fail(path, "Duplicate id");
      return seen;
    };
    const known = (path: (string | number)[], from: ReadonlySet<string>, id: string, what: string) => {
      if (!from.has(id)) fail(path, `Unknown ${what} ${id}`);
    };
    const characters = ids(["characters"], pack.characters);
    const lessons = ids(["lessons"], pack.lessons);
    const targets = {
      phrases: ids(["phrasePacks"], pack.phrasePacks),
      dialogue: ids(["dialogues"], pack.dialogues),
      roleplay: ids(["roleplays"], pack.roleplays),
    };
    ids(["arcs"], pack.arcs);
    pack.arcs.forEach((arc, a) => arc.lessonIds.forEach((id, l) => known(["arcs", a, "lessonIds", l], lessons, id, "lesson")));
    pack.lessons.forEach((lesson, l) =>
      lesson.steps.forEach(({ kind, ref }, s) => known(["lessons", l, "steps", s, "ref"], targets[kind], ref, kind)));
    pack.phrasePacks.forEach((phrases, p) => ids(["phrasePacks", p, "phrases"], phrases.phrases));
    pack.dialogues.forEach((dialogue, d) => {
      const nodes = ids(["dialogues", d, "nodes"], dialogue.nodes);
      known(["dialogues", d, "start"], nodes, dialogue.start, "node");
      dialogue.nodes.forEach((node, n) => {
        const at = ["dialogues", d, "nodes", n];
        known([...at, "speaker"], characters, node.speaker, "character");
        if (node.next !== null) known([...at, "next"], nodes, node.next, "node");
        node.choices.forEach((choice, c) => known([...at, "choices", c, "next"], nodes, choice.next, "node"));
      });
    });
    pack.roleplays.forEach((roleplay, r) => {
      known(["roleplays", r, "learner"], characters, roleplay.learner, "character");
      roleplay.turns.forEach((turn, t) => known(["roleplays", r, "turns", t, "speaker"], characters, turn.speaker, "character"));
    });
  });
export type CurriculumManifest = z.infer<typeof CurriculumManifest>;
