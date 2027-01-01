import type { StarterLanguage } from "../languages";
import type { PictureId, TileId } from "./art/Picture";

export type StoryLane = StarterLanguage;

/** One line of Chinese, exactly as the lesson script has it. */
export interface Line {
  /** Names its recording. Two people may say the same words. */
  id: string;
  text: string;
  reading: string;
  english: string;
}

/** What the picture turns into once something has happened. */
export interface Shown {
  picture: PictureId;
  line?: Line;
  /** A few words at most. */
  note?: string;
}

export interface Choice {
  id: string;
  /** Every answer is a picture, except where the choice is between two words already taught. */
  picture?: PictureId;
  word?: Line;
  /** For a screen reader, and shown under the picture once it is picked. */
  name: string;
  right?: boolean;
  /** Shown when this answer is picked, right or wrong. */
  after?: Shown;
}

interface BeatBase {
  id: string;
  picture: PictureId;
}

/** Look and listen. */
export interface ShowBeat extends BeatBase {
  kind: "show";
  lines?: Line[];
  note?: string;
  /** Plays the lines at full speed, one after another. */
  fast?: boolean;
  /** Shows what the lines mean. Leave it out when a guess comes next. */
  meaning?: boolean;
}

/** Hear a line, then pick a picture. The explanation comes after. */
export interface GuessBeat extends BeatBase {
  kind: "guess";
  ask: string;
  line?: Line;
  choices: Choice[];
  /** Any answer moves on, and the right one is shown afterwards. */
  vote?: boolean;
  after?: Shown;
}

/** Say one line out loud. What was heard decides what happens. */
export interface SayBeat extends BeatBase {
  kind: "say";
  ask?: string;
  /** What somebody says to you first. */
  cue?: Line;
  line: Line;
  /** Has to be shouted. */
  loud?: boolean;
  waitMs?: number;
  after: Shown;
  /** Nothing was heard, or it was too quiet. */
  quiet?: Shown;
  /** The last syllable went up, as an English question does. */
  rising?: Shown;
}

export interface ReplyChoice {
  id: string;
  /** What this answer gets you. Leave it out for a trap, where the picture would give the game away. */
  picture?: TileId;
  name: string;
  line: Line;
  after: Shown;
  /** The thing this answer leaves you holding. */
  keeps?: string;
  /** A funny dead end. The learner picks again. */
  again?: boolean;
}

/** Somebody asks. The answer you pick, then say, decides what you get. */
export interface ReplyBeat extends BeatBase {
  kind: "reply";
  cue: Line;
  ask?: string;
  choices: ReplyChoice[];
}

export interface Dish {
  id: string;
  picture: TileId;
  name: string;
  line: Line;
  after: Shown;
  /** The tones of the syllables that set it apart from its twin, when they are said differently from how they are written. */
  said?: number[];
}

/** Two lines that differ only in their tune. The waiter brings whichever was said. */
export interface OrderBeat extends BeatBase {
  kind: "order";
  ask: string;
  cue?: Line;
  /** The thing to ask for. */
  want: string;
  dishes: readonly [Dish, Dish];
  /** Draws both tunes above the line. */
  help?: boolean;
}

/** Order everything still missing from the shelf, wrong ones on purpose. */
export interface CollectBeat extends BeatBase {
  kind: "collect";
  ask: string;
  pairs: readonly (readonly [Dish, Dish])[];
}

export interface Tune {
  line: Line;
  picture: TileId;
  /** How to move a hand to it, in a few words. */
  move: string;
  /** The syllables whose tune matters, counted from 0. */
  marks: number[];
  /** The tones as they are said, when that differs from how they are written. */
  said?: number[];
}

/** Two or three tunes side by side, each with a hand movement. */
export interface TuneBeat extends BeatBase {
  kind: "tune";
  ask: string;
  tunes: Tune[];
}

export interface HidingPlace {
  id: string;
  picture: TileId;
  name: string;
  clue: Line;
  scene: PictureId;
}

/** A real game of hide and seek. The phone answers a shout with a clue. */
export interface HideBeat extends BeatBase {
  kind: "hide";
  shout: Line;
  here: Line;
  found: Line;
  again: Line;
  places: HidingPlace[];
}

export type Beat = ShowBeat | GuessBeat | SayBeat | ReplyBeat | OrderBeat | CollectBeat | TuneBeat | HideBeat;

export interface ShelfItem {
  id: string;
  picture: TileId;
  name: string;
}

export interface ReplyAnswer {
  id: string;
  picture: TileId;
  name: string;
  /** What they may have said, when the lesson script has it. */
  line?: Line;
  /** A few words back. */
  note: string;
  /** They have not tried it yet, so the line stays up for tonight. */
  later?: boolean;
}

export interface Story {
  beats: Beat[];
  /** `collect` has a place for every item from the start. `bag` shows only what the learner left with. */
  shelf?: { kind: "collect" | "bag"; name: string; items: ShelfItem[] };
  tonight: { picture: PictureId; lines: Line[]; ask: string };
  /** Asked the next day: "What did they say back?" */
  reply: ReplyAnswer[];
}

export interface TaughtWord {
  text: string;
  /** One reading for each character, with spaces between. */
  reading: string;
}

/** What Home needs to know about a story before it is opened. */
export interface StoryCard {
  id: string;
  /** Its number in the lesson script. */
  number: number;
  /** What people do back once you can do this, as in the level check. */
  level: 1 | 2;
  title: string;
  hook: string;
  lanes: readonly StoryLane[];
  audience: "adult" | "child";
  minutes: number;
  cover: PictureId;
  /** The words a learner who finishes it has met. */
  words: Partial<Record<StoryLane, readonly TaughtWord[]>>;
  /** Tone pairs in the word graph that the story plays with. */
  tonePairs?: readonly string[];
}

export interface Lesson extends StoryCard {
  story: (lane: StoryLane) => Story;
}
