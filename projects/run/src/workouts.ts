// Clean, science-backed starter templates for minimalist strength, tendon armor, and climbing durability.
// Users can create and customize their own private templates with optional personal video links.

export interface ExerciseSpec {
  id: string;
  name: string;
  sets: string;
  reps: string;
  cue: string;
  tag: "strength" | "tendon" | "hamstring" | "climber" | "spring" | "mobility";
  video_url?: string;
  insertional_swap?: string;
  climb_tired_swap?: string;
}

export interface WorkoutTemplate {
  id: string;
  name: string;
  minutes: number;
  summary: string;
  exercises: ExerciseSpec[];
}

export const STARTER_TEMPLATES: readonly WorkoutTemplate[] = [
  {
    id: "minimal-a",
    name: "Minimalist Day A (Squat + Push + RDL + Armor)",
    minutes: 38,
    summary: "Health and movement efficiency over vanity volume. Squat, press, slow-lowering RDL, heavy calves, and 5-minute elbow armor.",
    exercises: [
      {
        id: "pogo",
        name: "Low Pogo Hops",
        sets: "2-3",
        reps: "15-20",
        cue: "Soft knees, light rhythm. Build mode only; swap to slow flat-floor calf raises if Achilles is stiff.",
        tag: "spring",
        insertional_swap: "Flat-floor slow calf raises (2 x 10)",
      },
      {
        id: "squat",
        name: "Squat (Barbell or Goblet)",
        sets: "4-5",
        reps: "5",
        cue: "Full tripod foot pressure, controlled depth, leave ~2 clean reps in reserve.",
        tag: "strength",
      },
      {
        id: "press",
        name: "Overhead or Incline Press",
        sets: "3-4",
        reps: "6-8",
        cue: "Antagonist pushing for climber shoulder health. Superset with squats to save time.",
        tag: "climber",
      },
      {
        id: "rdl",
        name: "Romanian Deadlift (RDL)",
        sets: "2-3",
        reps: "6-8",
        cue: "Push hips back horizontally, 3s slow lower, brief pause in the hamstring stretch.",
        tag: "hamstring",
      },
      {
        id: "calf-straight",
        name: "Heavy Straight-Knee Calf Raise",
        sets: "3-4",
        reps: "8-12",
        cue: "3s up, 3s down, RIR 2. Builds both soleus and upper calf and stiffens the Achilles.",
        tag: "tendon",
        insertional_swap: "Flat-floor straight-knee calf raise (never drop heel below flat)",
      },
      {
        id: "elbow-armor",
        name: "5-Min Elbow Armor (Ext + Flex + Twists)",
        sets: "2",
        reps: "12-15",
        cue: "Slow 3s/3s wrist extensions, wrist flexions, and light dumbbell pronation/supination twists.",
        tag: "climber",
      },
    ],
  },
  {
    id: "minimal-b",
    name: "Minimalist Day B (Deadlift + Pull + Single-Leg + Armor)",
    minutes: 40,
    summary: "Posterior chain, left-leg-first balance, knee-dominant hamstring eccentric, calves, and elbow/shoulder prehab.",
    exercises: [
      {
        id: "scap-pull",
        name: "Scapular Pull-Ups + Hollow Hold",
        sets: "2-3",
        reps: "10 / 15s",
        cue: "Initiate pulling from shoulders down and back without bending elbows.",
        tag: "climber",
      },
      {
        id: "deadlift",
        name: "Deadlift (Conventional or Trap Bar)",
        sets: "4-5",
        reps: "5",
        cue: "Brace and stand straight up. Use straps if fingers are tired from climbing.",
        tag: "strength",
        climb_tired_swap: "Trap Bar Deadlift with straps",
      },
      {
        id: "pullup",
        name: "Neutral-Grip or Ring Pull-Up",
        sets: "3-4",
        reps: "5-8",
        cue: "Keep wrists straight; neutral/ring grip protects medial elbows.",
        tag: "climber",
        climb_tired_swap: "Lat Pulldown or Inverted Row",
      },
      {
        id: "split-squat",
        name: "Single-Leg Split Squat or Reverse Lunge",
        sets: "2-3",
        reps: "8-10/side",
        cue: "Always start on your weaker side first and match the stronger side to the same clean reps.",
        tag: "strength",
      },
      {
        id: "nordic-slider",
        name: "Assisted Nordic Lowers or Heel Sliders",
        sets: "2-3",
        reps: "4-6",
        cue: "3 to 4s controlled lowering; pairs with Day A RDL for strong, flexible hamstrings.",
        tag: "hamstring",
      },
      {
        id: "calf-iso",
        name: "Heavy Calf Raise or 3s Isometric Holds",
        sets: "3-4",
        reps: "8-12 or 4x3s",
        cue: "High-strain load drives tendon stiffness. Isometric option: 6 x 4 x 3s at ~90% effort.",
        tag: "tendon",
        insertional_swap: "Flat-floor midrange isometric calf holds (5 x 30s at ~60-70%)",
      },
      {
        id: "copenhagen",
        name: "Copenhagen Plank + Elbow Armor",
        sets: "2",
        reps: "20s/side",
        cue: "Adductor armor for sprinting plus quick wrist extensions and pronation twists.",
        tag: "mobility",
      },
    ],
  },
  {
    id: "hangboard",
    name: "Fresh-Finger 20mm Hangboard Block",
    minutes: 15,
    summary: "Only when fingers are fresh and morning check-in has zero sharp palm-side A2 tenderness.",
    exercises: [
      {
        id: "no-hang-warm",
        name: "Feet-on-Floor Progressive Pulls",
        sets: "3",
        reps: "10s",
        cue: "Ramp 40% -> 60% -> 70% effort on 20mm edge to warm up finger tendons.",
        tag: "climber",
      },
      {
        id: "half-crimp",
        name: "20mm Half-Crimp Hang (No Thumb Lock)",
        sets: "4",
        reps: "7-10s",
        cue: "2 to 3 min rest. 90-degree middle knuckle, thumb relaxed beside index. Take weight off with toes/band if needed.",
        tag: "tendon",
      },
      {
        id: "open-hand",
        name: "20mm Open-Hand / 3-Finger Drag",
        sets: "2",
        reps: "7-10s",
        cue: "2 to 3 min rest. Add +1.25 kg only after 2 to 3 clean weeks with zero morning stiffness.",
        tag: "tendon",
      },
    ],
  },
];
