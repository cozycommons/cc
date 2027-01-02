import type { Distance } from "./sprints.ts";

// How today's warm-up is chosen. Rules marked "coaching" are cautious defaults, not study results.
export interface Body {
  calf: "fine" | "stiff" | "sore" | "painful";
  morning: "short" | "long"; // long: over 30 minutes of stiffness, or worse than usual
  feet: "barefoot" | "thin" | "cushioned";
  used: boolean; // at least 12 weeks of running barefoot or in thin shoes
  last: "recent" | "week" | "older" | "layoff"; // under 2 days, 2 to 6, 7 to 13, 14 or more
  bone: boolean; // one sore spot on a bone
  flared: boolean; // the last session hurt, or left the calves worse the next morning
  cold: boolean;
  over40: boolean;
}
export type Minutes = 8 | 12 | 15;
export interface Move { name: string; cue: string; easier: string; why: string; source?: string }
export interface Step extends Move { seconds: number; kind: "raise" | "move" | "drill" | "build" }
// sprint: timed all-out sprints. strides: relaxed build-ups only. stop: no running today.
export interface Warmup { mode: "sprint" | "strides" | "stop"; reason: string; canOverride: boolean; recheck: boolean; steps: Step[] }

const pubmed = (id: number) => `https://pubmed.ncbi.nlm.nih.gov/${id}/`;

const MOVES = {
  raise: { name: "Walk, then jog", cue: "Walk briskly for the first minute, then ease into a quiet, easy jog.", easier: "Keep walking briskly.", why: "Warmer muscles are one of the best understood reasons a warm-up helps.", source: pubmed(12744717) },
  feet: { name: "Toe-spread walk", cue: "Spread your toes wide and walk softly, feeling the whole foot.", easier: "Stand still and spread your toes.", why: "Coaching practice. It is a calm way to notice how your feet feel before they work hard." },
  rocks: { name: "Ankle rocks", cue: "Heel down. Glide your knee slowly forward over your toes, then back. Eight each side.", easier: "Use a smaller range, and stop before any pinch at the heel.", why: "Coaching practice for ankle bend. How far you get does not reliably predict injury.", source: pubmed(29772188) },
  raises: { name: "Slow calf raises", cue: "Both feet on flat ground. Two seconds up, two seconds down. Six with straight knees, then six with bent knees.", easier: "Do them sitting down.", why: "Loads the calf and Achilles slowly, at far less force than hopping.", source: pubmed(32658037) },
  swings: { name: "Leg swings", cue: "Hold on to something and swing one leg like a pendulum. Eight each side.", easier: "Swing lower.", why: "Moving stretches helped sprint times in a review of many studies.", source: pubmed(37644585) },
  lunge: { name: "Lunge and reach", cue: "Step softly into a lunge, front heel down, and reach tall. Five each side.", easier: "Stay in one place and make it shallow.", why: "Coaching practice. It opens the front of the hip while you stay in control." },
  hinge: { name: "Single-leg hinge", cue: "Soft knee. Push your hips back as the other leg reaches behind you. Five each side.", easier: "Keep your back toes on the ground.", why: "Coaching practice for hamstrings, balance and foot control." },
  march: { name: "A-march", cue: "Stay tall. Lift your knee to hip height with your toes up, then place your foot straight down under you.", easier: "March on the spot.", why: "Coaching practice for knee drive and hip flexion, with no jump to load the calf." },
  wall: { name: "Wall march", cue: "Lean into a fence like a plank. Drive one knee up, then switch. Six each side.", easier: "Switch slowly.", why: "Coaching practice for the lean and knee drive of your first steps." },
  dribbles: { name: "Ankle dribbles", cue: "Small, quick, quiet steps, as if over a curb at your ankle.", easier: "Walk it.", why: "Coaching practice for quick feet. In a study of similar drills the foot and ankle moved differently from running, so this stays short.", source: pubmed(39058574) },
} satisfies Record<string, Move>;

const step = (kind: Step["kind"], key: keyof typeof MOVES, seconds: number): Step => ({ kind, seconds, ...MOVES[key] });

function buildUps(efforts: number[], meters: number, seconds: number): Step[] {
  return efforts.map((effort, i) => ({
    kind: "build", seconds,
    name: `Build-up ${i + 1} of ${efforts.length}`,
    cue: `${meters} meters, building smoothly to about ${effort} percent. Then walk back.`,
    easier: "Stop speeding up sooner.",
    why: "Running faster bit by bit gets you ready to sprint. In a study of 12 soccer players, a short warm-up like this beat a longer general one.",
    source: "https://pmc.ncbi.nlm.nih.gov/articles/PMC6835031/",
  }));
}

function decide({ calf, bone, flared, morning, last, feet, used }: Body): Pick<Warmup, "mode" | "reason" | "canOverride"> {
  if (bone) return { mode: "stop", canOverride: false, reason: "One sore spot on a bone can be an early stress injury, which running makes worse. Get it checked before you run again." };
  if (calf === "painful") return { mode: "stop", canOverride: false, reason: "Your calf or Achilles hurts too much to run on today." };
  if (calf === "sore") return { mode: "strides", canOverride: false, reason: "Your calf or Achilles is sore, so no all-out sprints today. Stop if it gets worse." };
  if (morning === "long") return { mode: "strides", canOverride: false, reason: "That much morning stiffness says your Achilles needs an easier day." };
  if (flared) return { mode: "strides", canOverride: false, reason: "Your last session left your calves or feet unhappy, so today stays relaxed." };
  // Coaching defaults, so the runner has the last word.
  if (last === "recent") return { mode: "strides", canOverride: true, reason: "You sprinted in the last two days. Coaches usually leave at least two days between all-out sessions." };
  if (last === "layoff") return { mode: "strides", canOverride: true, reason: "It has been two weeks or more. Build back with a relaxed day or two first." };
  if (feet !== "cushioned" && !used) return { mode: "strides", canOverride: true, reason: "Your calves and feet are still getting used to less shoe. Keep fast running relaxed for now." };
  return { mode: "sprint", canOverride: false, reason: "" };
}

export function planWarmup(body: Body, distance: Distance, minutes: Minutes, override = false): Warmup {
  const verdict = decide(body);
  const mode = override && verdict.canOverride ? "sprint" : verdict.mode;
  if (mode === "stop") return { ...verdict, recheck: false, steps: [] };

  const tender = body.flared || body.calf !== "fine" || body.morning === "long";
  const gradual = body.over40 || body.last === "older" || body.last === "layoff";
  const littleShoe = body.feet !== "cushioned";
  const raise = { 8: 120, 12: 135, 15: 240 }[minutes] + (tender ? 120 : 0) + (body.cold ? 180 : 0) + (gradual ? 120 : 0);
  const steps = [step("raise", "raise", raise)];
  if (minutes > 8 && littleShoe) steps.push(step("raise", "feet", 45));
  steps.push(step("move", "rocks", 50));
  // Tender or barely covered feet always get the slow calf work, even on a short day.
  if (minutes > 8 || littleShoe || tender) steps.push(step("move", "raises", 55));
  steps.push(step("move", "swings", 50));
  if (minutes > 8) steps.push(step("move", "lunge", 45));
  if (minutes === 15) steps.push(step("move", "hinge", 45));
  if (minutes > 8) {
    steps.push(step("drill", "march", 60));
    // Quick, springy contacts cost the Achilles the most, so they are for fresh and used calves only.
    const springy = !tender && !body.over40 && (body.used || !littleShoe) && distance >= 100;
    steps.push(springy ? step("drill", "dribbles", 45) : step("drill", "wall", 45));
  }
  const efforts = mode === "strides" ? [60, 70, 80, 85] : gradual ? [60, 72, 82, 90] : distance === 200 ? [70, 82, 90] : minutes === 8 ? [65, 75, 85, 92] : [70, 85, 93];
  steps.push(...buildUps(efforts, distance === 200 ? 50 : distance === 40 ? 30 : 40, distance === 200 ? 85 : 70));
  return { ...verdict, mode, recheck: mode === "sprint" && tender, steps };
}

// One thing to feel while sprinting. Cues about the ground or the world tend to work better than cues about
// body parts, and one at a time is enough: https://pubmed.ncbi.nlm.nih.gov/34843301/
export const FOCUSES = {
  switch: { title: "Fast switch", cue: "Scissor your legs past each other, fast." },
  punch: { title: "Punch down", cue: "Punch the ground away, right under you." },
  spring: { title: "Springy", cue: "Bounce off the track like a stiff spring." },
  tall: { title: "Rise tall", cue: "Push back for five steps, then run tall." },
};
export type Focus = keyof typeof FOCUSES;

// A bad reaction holds the next few days back. After that the runner's answers today matter more.
export function flared(checkins: { moment: string; level: number; at: string }[], now: number) {
  return checkins.some(({ moment, level, at }) => now - Date.parse(at) < 3 * 86_400_000 && level >= (moment === "morning" ? 1 : 2));
}

// Seconds between the last build-up and the first sprint.
export const settleFor = (distance: Distance) => (distance === 200 ? 210 : 150);
export const total = (steps: Step[]) => steps.reduce((sum, { seconds }) => sum + seconds, 0);
