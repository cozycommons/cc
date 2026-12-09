import { useState, useMemo } from "react";

// ─────────────────────────────────────────────
// DATA MODEL
// Each exercise card contains everything the
// recommendation engine will eventually need.
// ─────────────────────────────────────────────

const PATTERNS = {
  H_PUSH:  "Horizontal Push",
  V_PUSH:  "Vertical Push",
  H_PULL:  "Horizontal Pull",
  V_PULL:  "Vertical Pull",
  SQUAT:   "Knee Dominant",
  HINGE:   "Hip Hinge",
  CARRY:   "Carry / Loaded",
  ISO_PUSH:"Isolation Push",
  ISO_PULL:"Isolation Pull",
  ISO_LEGS:"Isolation Legs",
  CORE:    "Core",
  RAISE:   "Lateral / Raise",
};

const MUSCLES = {
  CHEST:    "Chest",
  LATS:     "Lats",
  MID_BACK: "Mid Back",
  REAR_DELT:"Rear Delt",
  FRONT_DELT:"Front Delt",
  LAT_DELT: "Lateral Delt",
  TRAPS:    "Traps",
  BICEPS:   "Biceps",
  TRICEPS:  "Triceps",
  QUADS:    "Quads",
  HAMS:     "Hamstrings",
  GLUTES:   "Glutes",
  CALVES:   "Calves",
  CORE:     "Core",
  HIP_FLEX: "Hip Flexors",
  LOWER_BACK:"Lower Back",
};

// Fatigue cost: how systemically taxing (1=low, 5=high)
// recovery_hours: how long before same muscle should be hit again
// superset_with: exercise IDs that pair antagonistically
// substitutes: exercise IDs that fill the same role
// min_time_per_set: avg seconds per set incl. short rest (used for time budgeting)
// rest_seconds: research-backed rest between sets (not in a superset)
// seeded_weight: Jason's current working weight from Strong data

const EXERCISES = [
  // ── HORIZONTAL PUSH ──────────────────────────────────────────
  {
    id: "bench_barbell",
    name: "Bench Press",
    equipment: "Barbell",
    pattern: PATTERNS.H_PUSH,
    primary: [MUSCLES.CHEST],
    secondary: [MUSCLES.TRICEPS, MUSCLES.FRONT_DELT],
    sets: [3, 4],
    reps: [6, 8],
    seeded_weight: { value: 160, unit: "lb", note: "4×6 from May logs" },
    rest_seconds: 120,
    min_time_per_set: 150,
    fatigue_cost: 4,
    recovery_hours: 48,
    superset_with: ["pullup", "cable_row", "lat_pulldown"],
    substitutes: ["bench_db", "incline_db"],
    injury_risk: "low",
    notes: "Primary chest compound. Your strongest push. Bar to lower chest, shoulder blades pinched.",
    cue: "Drive through heels. Bar touches lower chest. Elbows ~45° from torso.",
    why: "Highest overload potential for chest + triceps. Your logs show steady progression here.",
  },
  {
    id: "bench_db",
    name: "Dumbbell Bench Press",
    equipment: "Dumbbell",
    pattern: PATTERNS.H_PUSH,
    primary: [MUSCLES.CHEST],
    secondary: [MUSCLES.TRICEPS, MUSCLES.FRONT_DELT],
    sets: [3, 4],
    reps: [8, 10],
    seeded_weight: { value: 55, unit: "lb each", note: "50s seen in recent logs" },
    rest_seconds: 90,
    min_time_per_set: 120,
    fatigue_cost: 3,
    recovery_hours: 48,
    superset_with: ["pullup", "cable_row", "lat_pulldown", "incline_row_db"],
    substitutes: ["bench_barbell", "incline_db"],
    injury_risk: "low",
    notes: "Good substitute on days barbell feels heavy or joints are beat up. Greater range of motion than barbell.",
    cue: "Neutral or pronated grip. Full stretch at bottom. Press to full extension without locking hard.",
    why: "More joint-friendly than barbell. Greater ROM can drive more chest activation.",
  },
  {
    id: "incline_db",
    name: "Incline Dumbbell Press",
    equipment: "Dumbbell",
    pattern: PATTERNS.H_PUSH,
    primary: [MUSCLES.CHEST],
    secondary: [MUSCLES.FRONT_DELT, MUSCLES.TRICEPS],
    sets: [3, 4],
    reps: [8, 10],
    seeded_weight: { value: 50, unit: "lb each", note: "50s for 10 reps in May logs" },
    rest_seconds: 90,
    min_time_per_set: 120,
    fatigue_cost: 3,
    recovery_hours: 48,
    superset_with: ["lat_pulldown", "cable_row", "pullup"],
    substitutes: ["bench_barbell", "bench_db"],
    injury_risk: "low",
    notes: "Hits upper chest angle flat bench misses. 30–45° incline. Pairs well with any vertical pull.",
    cue: "Don't go past 45° — shoulder impingement risk above that. Control descent.",
    why: "Upper chest underdeveloped if only doing flat bench. Differentiates stimulus from Workout A to C.",
  },
  {
    id: "chest_fly_cable",
    name: "Cable Chest Fly",
    equipment: "Cable",
    pattern: PATTERNS.H_PUSH,
    primary: [MUSCLES.CHEST],
    secondary: [],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 35, unit: "lb each side", note: "Estimate — not heavy in logs" },
    rest_seconds: 60,
    min_time_per_set: 80,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["reverse_fly_cable", "reverse_fly_machine", "cable_row"],
    substitutes: ["chest_fly_machine"],
    injury_risk: "low",
    notes: "Isolation finisher. Cable keeps tension at full extension unlike DB fly. Best as a superset with rear delt work.",
    cue: "Slight elbow bend throughout. Squeeze at center. Slow 3-sec negative.",
    why: "Maximizes chest stretch under load — different stimulus than compound pressing. Good finishing move.",
  },
  {
    id: "chest_fly_machine",
    name: "Machine Chest Fly",
    equipment: "Machine",
    pattern: PATTERNS.H_PUSH,
    primary: [MUSCLES.CHEST],
    secondary: [],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 70, unit: "lb", note: "Machine-specific — adjust by feel" },
    rest_seconds: 60,
    min_time_per_set: 75,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["reverse_fly_cable", "reverse_fly_machine"],
    substitutes: ["chest_fly_cable"],
    injury_risk: "low",
    notes: "Good on recovery days or when cables are occupied. More stable path than cable version.",
    cue: "Set seat so handles are at chest height. Don't hyperextend arms at back.",
    why: "Same stimulus as cable fly but guided — lower skill requirement, good for higher rep finishers.",
  },

  // ── VERTICAL PUSH ─────────────────────────────────────────────
  {
    id: "ohp_db",
    name: "Overhead Press",
    equipment: "Dumbbell",
    pattern: PATTERNS.V_PUSH,
    primary: [MUSCLES.FRONT_DELT, MUSCLES.LAT_DELT],
    secondary: [MUSCLES.TRICEPS, MUSCLES.TRAPS],
    sets: [3, 4],
    reps: [6, 8],
    seeded_weight: { value: 50, unit: "lb each", note: "30s in 2022, estimate 40s now" },
    rest_seconds: 90,
    min_time_per_set: 120,
    fatigue_cost: 3,
    recovery_hours: 48,
    superset_with: ["cable_row", "lat_pulldown", "pullup"],
    substitutes: ["lateral_raise_cable"],
    injury_risk: "low",
    notes: "Primary shoulder compound. Replaces your old Shoulders day when paired with lateral raises + rear delt work.",
    cue: "Brace core. Press in slight arc — bar path clears forehead then goes vertical. Full lockout.",
    why: "Most efficient shoulder exercise — hits all three delt heads plus triceps. Drops your old dedicated Shoulders day.",
  },

  // ── VERTICAL PULL ─────────────────────────────────────────────
  {
    id: "pullup",
    name: "Pull-Up",
    equipment: "Bodyweight",
    pattern: PATTERNS.V_PULL,
    primary: [MUSCLES.LATS],
    secondary: [MUSCLES.BICEPS, MUSCLES.REAR_DELT, MUSCLES.MID_BACK],
    sets: [3, 4],
    reps: [5, 8],
    seeded_weight: { value: 0, unit: "bodyweight", note: "14/7/5/5 BW in May. Consider adding weight soon." },
    rest_seconds: 120,
    min_time_per_set: 150,
    fatigue_cost: 4,
    recovery_hours: 48,
    superset_with: ["bench_barbell", "bench_db", "incline_db", "ohp_db"],
    substitutes: ["lat_pulldown"],
    injury_risk: "low",
    notes: "Your strongest pull. 14 reps BW = time to add weight (belt or vest). Best antagonist pair for bench.",
    cue: "Full dead hang at bottom. Drive elbows to hips — don't just pull with arms. Chin over bar.",
    why: "Highest lat activation per unit time. Your logs confirm you're strong here — progressive overload ready.",
  },
  {
    id: "lat_pulldown",
    name: "Lat Pulldown",
    equipment: "Machine",
    pattern: PATTERNS.V_PULL,
    primary: [MUSCLES.LATS],
    secondary: [MUSCLES.BICEPS, MUSCLES.REAR_DELT],
    sets: [3, 4],
    reps: [7, 10],
    seeded_weight: { value: 90, unit: "lb", note: "Machine units in old logs — set by feel" },
    rest_seconds: 90,
    min_time_per_set: 110,
    fatigue_cost: 3,
    recovery_hours: 48,
    superset_with: ["incline_db", "bench_db", "ohp_db"],
    substitutes: ["pullup"],
    injury_risk: "low",
    notes: "Use as pull-up substitute on days pull-ups are already fatigued from a prior session. Also good for volume top-up.",
    cue: "Lean back slightly (~15°). Pull to upper chest. Elbows drive straight down, not back.",
    why: "Same movement pattern as pull-up with adjustable load. Important for Workout C when pull-ups are pre-fatigued.",
  },

  // ── HORIZONTAL PULL ───────────────────────────────────────────
  {
    id: "cable_row",
    name: "Seated Cable Row",
    equipment: "Cable",
    pattern: PATTERNS.H_PULL,
    primary: [MUSCLES.MID_BACK],
    secondary: [MUSCLES.BICEPS, MUSCLES.REAR_DELT, MUSCLES.LATS],
    sets: [3, 4],
    reps: [8, 10],
    seeded_weight: { value: 120, unit: "lb", note: "Estimate from machine progression" },
    rest_seconds: 90,
    min_time_per_set: 110,
    fatigue_cost: 3,
    recovery_hours: 48,
    superset_with: ["bench_barbell", "bench_db", "ohp_db", "chest_fly_cable"],
    substitutes: ["incline_row_db"],
    injury_risk: "low",
    notes: "Horizontal pull for mid-back thickness. Pairs antagonistically with any press. Pull to lower sternum.",
    cue: "Chest tall, slight lean back at start. Drive elbows past torso. Squeeze shoulder blades at end.",
    why: "Mid-back and rhomboids often underdeveloped in push-dominant programs. Balances shoulder health.",
  },
  {
    id: "incline_row_db",
    name: "Incline Dumbbell Row",
    equipment: "Dumbbell",
    pattern: PATTERNS.H_PULL,
    primary: [MUSCLES.MID_BACK, MUSCLES.LATS],
    secondary: [MUSCLES.BICEPS, MUSCLES.REAR_DELT],
    sets: [3, 4],
    reps: [8, 10],
    seeded_weight: { value: 50, unit: "lb each", note: "30s in early logs, likely 35–40 now" },
    rest_seconds: 90,
    min_time_per_set: 110,
    fatigue_cost: 3,
    recovery_hours: 48,
    superset_with: ["bench_db", "incline_db", "chest_fly_cable"],
    substitutes: ["cable_row"],
    injury_risk: "low",
    notes: "Chest-supported so lower back isn't loaded. Good on days lower back is fatigued from leg work.",
    cue: "Chest flat on bench. Pull to hip, elbow close to body. Full stretch at bottom.",
    why: "Chest support removes lower back from the equation — safer pairing on days after leg sessions.",
  },

  // ── ISOLATION PULL ────────────────────────────────────────────
  {
    id: "reverse_fly_cable",
    name: "Reverse Fly (Cable)",
    equipment: "Cable",
    pattern: PATTERNS.ISO_PULL,
    primary: [MUSCLES.REAR_DELT],
    secondary: [MUSCLES.MID_BACK, MUSCLES.TRAPS],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 20, unit: "lb each side", note: "Light — form over weight" },
    rest_seconds: 60,
    min_time_per_set: 75,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["chest_fly_cable", "chest_fly_machine", "lateral_raise_cable"],
    substitutes: ["reverse_fly_machine"],
    injury_risk: "low",
    notes: "Rear delt is the most neglected muscle in push-dominant programs. Critical for shoulder health and MT guard.",
    cue: "Arms nearly straight. Lead with elbows — don't use traps. Squeeze at peak contraction.",
    why: "Rear delt weakness causes shoulder impingement over time. Non-negotiable for long-term health.",
  },
  {
    id: "reverse_fly_machine",
    name: "Reverse Fly (Machine)",
    equipment: "Machine",
    pattern: PATTERNS.ISO_PULL,
    primary: [MUSCLES.REAR_DELT],
    secondary: [MUSCLES.MID_BACK, MUSCLES.TRAPS],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 40, unit: "lb", note: "Machine-specific" },
    rest_seconds: 60,
    min_time_per_set: 70,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["chest_fly_cable", "chest_fly_machine"],
    substitutes: ["reverse_fly_cable"],
    injury_risk: "low",
    notes: "Pec deck in reverse position. More stable than cable. Good for higher reps.",
    cue: "Same as cable version. Arms slightly bent. Don't let traps dominate.",
    why: "Identical stimulus to cable reverse fly with guided path — good when cable station is busy.",
  },
  {
    id: "hammer_curl",
    name: "Hammer Curl",
    equipment: "Dumbbell",
    pattern: PATTERNS.ISO_PULL,
    primary: [MUSCLES.BICEPS],
    secondary: [],
    sets: [3],
    reps: [6, 8],
    seeded_weight: { value: 35, unit: "lb each", note: "35s in May/June logs" },
    rest_seconds: 60,
    min_time_per_set: 75,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["tricep_pushdown", "ohp_db"],
    substitutes: ["bicep_curl_db"],
    injury_risk: "low",
    notes: "Neutral grip hits brachialis — thickens the arm and helps with MT clinch strength. Your go-to curl.",
    cue: "No swinging. Squeeze hard at top. Controlled 2-sec negative.",
    why: "Brachialis sits under the bicep — developing it pushes the bicep up, making arms look thicker.",
  },
  {
    id: "bicep_curl_db",
    name: "Bicep Curl",
    equipment: "Dumbbell",
    pattern: PATTERNS.ISO_PULL,
    primary: [MUSCLES.BICEPS],
    secondary: [],
    sets: [3],
    reps: [6, 8],
    seeded_weight: { value: 30, unit: "lb each", note: "Estimate based on hammer curl strength" },
    rest_seconds: 60,
    min_time_per_set: 75,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["tricep_pushdown", "lateral_raise_cable"],
    substitutes: ["hammer_curl"],
    injury_risk: "low",
    notes: "Supinated curl — different bicep head than hammer curl. Alternate between sessions for full development.",
    cue: "Full supination at top. Don't let shoulders roll forward. No body English.",
    why: "Complements hammer curls by targeting the long head of the bicep more directly.",
  },

  // ── ISOLATION PUSH ────────────────────────────────────────────
  {
    id: "tricep_pushdown",
    name: "Tricep Pushdown",
    equipment: "Cable",
    pattern: PATTERNS.ISO_PUSH,
    primary: [MUSCLES.TRICEPS],
    secondary: [],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 110, unit: "lb", note: "110 lb straight bar in May/June logs" },
    rest_seconds: 60,
    min_time_per_set: 75,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["hammer_curl", "bicep_curl_db"],
    substitutes: [],
    injury_risk: "low",
    notes: "Your most consistent isolation exercise. Elbows pinned to sides — note from your logs says this.",
    cue: "Elbows by sides, squeeze shoulder blades. Full extension at bottom. Slow negative.",
    why: "Triceps are ~60% of upper arm mass. Already in your routine — keep it as the go-to arm finisher.",
  },
  {
    id: "lateral_raise_cable",
    name: "Lateral Raise (Cable)",
    equipment: "Cable",
    pattern: PATTERNS.RAISE,
    primary: [MUSCLES.LAT_DELT],
    secondary: [],
    sets: [3],
    reps: [7, 10],
    seeded_weight: { value: 20, unit: "lb each side", note: "12.5 in early logs — probably higher now" },
    rest_seconds: 60,
    min_time_per_set: 70,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: ["bicep_curl_db", "hammer_curl", "reverse_fly_cable"],
    substitutes: [],
    injury_risk: "low",
    notes: "Cable keeps tension at top of movement unlike dumbbell. Critical for shoulder width. Light weight, strict form.",
    cue: "Lead with elbow. Pinky slightly higher than thumb. No shrugging — trap dominance kills the exercise.",
    why: "Lateral delt gives shoulder width. OHP alone doesn't fully develop the lateral head.",
  },

  // ── KNEE DOMINANT (SQUAT) ─────────────────────────────────────
  {
    id: "squat_barbell",
    name: "Barbell Squat",
    equipment: "Barbell",
    pattern: PATTERNS.SQUAT,
    primary: [MUSCLES.QUADS, MUSCLES.GLUTES],
    secondary: [MUSCLES.HAMS, MUSCLES.CORE, MUSCLES.LOWER_BACK],
    sets: [3, 4],
    reps: [5, 6],
    seeded_weight: { value: 135, unit: "lb", note: "135 for 5–6 reps in May logs — early stage" },
    rest_seconds: 150,
    min_time_per_set: 190,
    fatigue_cost: 5,
    recovery_hours: 72,
    superset_with: ["rdl_db", "leg_curl"],
    substitutes: ["leg_press"],
    injury_risk: "low",
    notes: "Most systemically taxing exercise in the library. DO NOT do this the day before a run. Start conservative.",
    cue: "Brace like you're about to get punched. Knees track toes. Break parallel if mobility allows.",
    why: "No substitute for full lower body development. Critical for MT base and running power.",
  },
  {
    id: "leg_press",
    name: "Seated Leg Press",
    equipment: "Machine",
    pattern: PATTERNS.SQUAT,
    primary: [MUSCLES.QUADS, MUSCLES.GLUTES],
    secondary: [MUSCLES.HAMS],
    sets: [3, 4],
    reps: [8, 10],
    seeded_weight: { value: 270, unit: "lb", note: "Machine-specific" },
    rest_seconds: 120,
    min_time_per_set: 150,
    fatigue_cost: 4,
    recovery_hours: 60,
    superset_with: ["leg_curl", "rdl_db"],
    substitutes: ["squat_barbell"],
    injury_risk: "low",
    notes: "Good squat substitute when lower back is fatigued or you're still building squat confidence. Higher reps OK.",
    cue: "Don't lock knees at top. Feet hip-width. Control the descent — don't let weight crash.",
    why: "Removes lower back from the equation. Useful on days squat feels too taxing given MT or run schedule.",
  },
  {
    id: "leg_extension",
    name: "Leg Extension",
    equipment: "Machine",
    pattern: PATTERNS.ISO_LEGS,
    primary: [MUSCLES.QUADS],
    secondary: [],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 50, unit: "lb", note: "40–50 lb in May logs" },
    rest_seconds: 60,
    min_time_per_set: 80,
    fatigue_cost: 2,
    recovery_hours: 48,
    superset_with: ["leg_curl"],
    substitutes: [],
    injury_risk: "low",
    notes: "Quad isolation. Pairs perfectly antagonistically with leg curl. Already in your logs.",
    cue: "Full extension, hold 1 sec at top. Slow 3-sec negative. Don't use momentum.",
    why: "Finishes quads after compound work. Superset with leg curl — perfect antagonist pair for time efficiency.",
  },

  // ── HIP HINGE ─────────────────────────────────────────────────
  {
    id: "rdl_db",
    name: "Romanian Deadlift (DB)",
    equipment: "Dumbbell",
    pattern: PATTERNS.HINGE,
    primary: [MUSCLES.HAMS, MUSCLES.GLUTES],
    secondary: [MUSCLES.LOWER_BACK],
    sets: [3, 4],
    reps: [8, 10],
    seeded_weight: { value: 50, unit: "lb each", note: "Start here — hip hinge is new pattern for you" },
    rest_seconds: 120,
    min_time_per_set: 150,
    fatigue_cost: 5,
    recovery_hours: 60,
    superset_with: ["squat_barbell", "leg_press", "leg_extension"],
    substitutes: [],
    injury_risk: "low",
    notes: "Chosen over barbell RDL — less spinal load, easier to learn the hinge pattern. Completely new movement for you.",
    cue: "Soft knee bend. Push hips back (not down). Bar stays close to legs. Feel hamstring stretch.",
    why: "Hip hinge is absent from your entire training history. Critical for hamstring health, running stride, MT kicks.",
  },

  // ── ISOLATION LEGS ────────────────────────────────────────────
  {
    id: "leg_curl",
    name: "Seated Leg Curl",
    equipment: "Machine",
    pattern: PATTERNS.ISO_LEGS,
    primary: [MUSCLES.HAMS],
    secondary: [],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 65, unit: "lb", note: "60–70 lb in May logs" },
    rest_seconds: 60,
    min_time_per_set: 80,
    fatigue_cost: 2,
    recovery_hours: 48,
    superset_with: ["leg_extension", "squat_barbell"],
    substitutes: [],
    injury_risk: "low",
    notes: "Hamstring isolation. Pairs antagonistically with leg extension. Already in your logs.",
    cue: "Don't let hips lift off pad. Full range of motion. Squeeze at bottom, control the return.",
    why: "Hamstring isolation important for knee health alongside all your running. Prevents quad dominance.",
  },
  {
    id: "calf_press",
    name: "Calf Press (Leg Press Machine)",
    equipment: "Machine",
    pattern: PATTERNS.ISO_LEGS,
    primary: [MUSCLES.CALVES],
    secondary: [],
    sets: [3, 4],
    reps: [12, 15],
    seeded_weight: { value: 180, unit: "lb", note: "Machine-specific — go moderate" },
    rest_seconds: 45,
    min_time_per_set: 60,
    fatigue_cost: 1,
    recovery_hours: 24,
    superset_with: [],
    substitutes: [],
    injury_risk: "low",
    notes: "Optional finisher on leg days. Calves respond to higher reps. Only add if under 30 min.",
    cue: "Full stretch at bottom. Full extension at top. Pause at both ends.",
    why: "Calves take significant load during running and MT footwork. Low cost, high relevance.",
  },

  // ── CORE ──────────────────────────────────────────────────────
  {
    id: "hanging_knee_raise",
    name: "Hanging Knee Raise",
    equipment: "Bodyweight",
    pattern: PATTERNS.CORE,
    primary: [MUSCLES.CORE],
    secondary: [MUSCLES.HIP_FLEX],
    sets: [3],
    reps: [10, 12],
    seeded_weight: { value: 0, unit: "bodyweight", note: "Bodyweight" },
    rest_seconds: 45,
    min_time_per_set: 60,
    fatigue_cost: 1,
    recovery_hours: 24,
    superset_with: [],
    substitutes: ["ab_wheel"],
    injury_risk: "low",
    notes: "Core finisher on leg days. Every MT strike originates from a braced core. Pull-up bar you already have.",
    cue: "Control the swing. Exhale at top. Don't use momentum — slow and deliberate.",
    why: "MT-specific — rotational core strength directly transfers to punching and kicking power.",
  },
  {
    id: "ab_wheel",
    name: "Ab Wheel Rollout",
    equipment: "Ab Wheel",
    pattern: PATTERNS.CORE,
    primary: [MUSCLES.CORE],
    secondary: [MUSCLES.LOWER_BACK, MUSCLES.LATS],
    sets: [3],
    reps: [8, 10],
    seeded_weight: { value: 0, unit: "bodyweight", note: "Bodyweight" },
    rest_seconds: 45,
    min_time_per_set: 60,
    fatigue_cost: 2,
    recovery_hours: 36,
    superset_with: [],
    substitutes: ["hanging_knee_raise"],
    injury_risk: "low",
    notes: "Harder than it looks. Start from knees if full rollout is too difficult. Tremendous anti-extension core strength.",
    cue: "Brace hard. Don't let lower back sag. Roll only as far as you can maintain a neutral spine.",
    why: "Anti-extension core strength is more functional than crunches for MT and running posture.",
  },
];

// ─────────────────────────────────────────────
// FILTER / SORT CONFIG
// ─────────────────────────────────────────────

const ALL_PATTERNS = [...new Set(EXERCISES.map(e => e.pattern))].sort();
const ALL_EQUIPMENT = [...new Set(EXERCISES.map(e => e.equipment))].sort();

const FATIGUE_LABELS = { 1: "Very Low", 2: "Low", 3: "Moderate", 4: "High", 5: "Very High" };
const FATIGUE_COLORS = { 1: "#4ADE80", 2: "#A3E635", 3: "#FACC15", 4: "#FB923C", 5: "#F87171" };


// ─────────────────────────────────────────────
// COMPONENTS
// ─────────────────────────────────────────────

function Tag({ children, color = "#2A2A2A", textColor = "#888", small }) {
  return (
    <span style={{
      background: color,
      color: textColor,
      fontSize: small ? "8px" : "9px",
      padding: small ? "2px 6px" : "3px 8px",
      borderRadius: "2px",
      letterSpacing: "0.8px",
      fontWeight: "600",
      whiteSpace: "nowrap",
      textTransform: "uppercase",
    }}>
      {children}
    </span>
  );
}

function MuscleTag({ muscle, isPrimary }) {
  return (
    <Tag color={isPrimary ? "#1A2A1A" : "#1A1A2A"} textColor={isPrimary ? "#86EFAC" : "#93C5FD"}>
      {isPrimary ? "●" : "○"} {muscle}
    </Tag>
  );
}

function SupersetBadge({ id, allExercises }) {
  const ex = allExercises.find(e => e.id === id);
  if (!ex) return null;
  return (
    <Tag color="#1A1A2A" textColor="#A78BFA">⇄ {ex.name}</Tag>
  );
}

function ExerciseCard({ ex, allExercises, isSelected, onSelect }) {
  const [expanded, setExpanded] = useState(false);
  const fc = ex.fatigue_cost;

  return (
    <div
      style={{
        background: isSelected ? "#141420" : "#0E0E0E",
        border: `1px solid ${isSelected ? "#4B3FA8" : "#1A1A1A"}`,
        borderLeft: `3px solid ${FATIGUE_COLORS[fc]}`,
        borderRadius: "3px",
        overflow: "hidden",
        cursor: "pointer",
        transition: "border-color 0.15s",
      }}
    >
      {/* Card Header */}
      <div
        onClick={() => { setExpanded(!expanded); onSelect(ex.id); }}
        style={{ padding: "14px 16px" }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", marginBottom: "8px" }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: "13px", fontWeight: "700", color: "#F0EDE6", marginBottom: "2px", letterSpacing: "-0.2px" }}>
              {ex.name}
            </div>
            <div style={{ fontSize: "10px", color: "#555", letterSpacing: "0.5px" }}>
              {ex.pattern} · {ex.equipment}
            </div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "4px", flexShrink: 0 }}>
            <div style={{ fontSize: "11px", color: "#888" }}>
              {ex.sets[0]}–{ex.sets[1] || ex.sets[0]}
              <span style={{ color: "#444" }}> sets</span> ·{" "}
              {ex.reps[0]}–{ex.reps[1]}
              <span style={{ color: "#444" }}> reps</span>
            </div>
            {ex.seeded_weight.value !== null && (
              <div style={{ fontSize: "11px", color: "#A78BFA", fontWeight: "600" }}>
                {ex.seeded_weight.value} {ex.seeded_weight.unit}
              </div>
            )}
          </div>
        </div>

        {/* Muscle tags */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginBottom: "8px" }}>
          {ex.primary.map(m => <MuscleTag key={m} muscle={m} isPrimary />)}
          {ex.secondary.map(m => <MuscleTag key={m} muscle={m} isPrimary={false} />)}
        </div>

        {/* Fatigue row */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
            <span style={{ fontSize: "9px", color: "#444", textTransform: "uppercase", letterSpacing: "1px" }}>Fatigue</span>
            <Tag color={FATIGUE_COLORS[fc] + "22"} textColor={FATIGUE_COLORS[fc]}>
              {FATIGUE_LABELS[fc]}
            </Tag>
          </div>
          <div style={{ marginLeft: "auto", fontSize: "9px", color: "#444" }}>
            {expanded ? "▲" : "▼"}
          </div>
        </div>
      </div>

      {/* Expanded Detail */}
      {expanded && (
        <div style={{ borderTop: "1px solid #181818", padding: "14px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>

          {/* Rest + Time */}
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <div style={{ background: "#141414", border: "1px solid #1E1E1E", padding: "8px 12px", borderRadius: "2px", flex: 1 }}>
              <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "3px" }}>Rest Between Sets</div>
              <div style={{ fontSize: "13px", fontWeight: "700", color: "#F0EDE6" }}>{ex.rest_seconds}s</div>
              <div style={{ fontSize: "9px", color: "#444", marginTop: "1px" }}>
                {ex.rest_seconds <= 60 ? "Short — metabolic" : ex.rest_seconds <= 90 ? "Moderate — hypertrophy" : "Long — strength/CNS"}
              </div>
            </div>
            <div style={{ background: "#141414", border: "1px solid #1E1E1E", padding: "8px 12px", borderRadius: "2px", flex: 1 }}>
              <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "3px" }}>Recovery Window</div>
              <div style={{ fontSize: "13px", fontWeight: "700", color: "#F0EDE6" }}>{ex.recovery_hours}h</div>
              <div style={{ fontSize: "9px", color: "#444", marginTop: "1px" }}>before same muscle again</div>
            </div>
            <div style={{ background: "#141414", border: "1px solid #1E1E1E", padding: "8px 12px", borderRadius: "2px", flex: 1 }}>
              <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "3px" }}>~Time/Set</div>
              <div style={{ fontSize: "13px", fontWeight: "700", color: "#F0EDE6" }}>{Math.round(ex.min_time_per_set / 60)}m</div>
              <div style={{ fontSize: "9px", color: "#444", marginTop: "1px" }}>incl. short rest</div>
            </div>
          </div>

          {/* Weight seed */}
          {ex.seeded_weight.note && (
            <div style={{ background: "#100E1A", border: "1px solid #2A2060", padding: "9px 12px", borderRadius: "2px" }}>
              <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "3px" }}>Seeded Weight</div>
              <div style={{ fontSize: "12px", color: "#A78BFA" }}>
                {ex.seeded_weight.value !== null ? `${ex.seeded_weight.value} ${ex.seeded_weight.unit}` : "Machine units"}
              </div>
              <div style={{ fontSize: "10px", color: "#555", marginTop: "2px" }}>{ex.seeded_weight.note}</div>
            </div>
          )}

          {/* Why */}
          <div style={{ background: "#0D0D0D", border: "1px solid #181818", padding: "10px 12px", borderRadius: "2px" }}>
            <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "5px" }}>Why This Exercise</div>
            <div style={{ fontSize: "11px", color: "#AAA", lineHeight: "1.6" }}>{ex.why}</div>
          </div>

          {/* Cue */}
          <div style={{ background: "#0D0D0D", borderLeft: "2px solid #E8FF47", padding: "10px 12px", borderRadius: "2px" }}>
            <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "5px" }}>Form Cue</div>
            <div style={{ fontSize: "11px", color: "#AAA", lineHeight: "1.6" }}>{ex.cue}</div>
          </div>

          {/* Notes */}
          {ex.notes && (
            <div style={{ fontSize: "10px", color: "#555", lineHeight: "1.6", fontStyle: "italic" }}>
              {ex.notes}
            </div>
          )}

          {/* Superset pairs */}
          {ex.superset_with.length > 0 && (
            <div>
              <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "6px" }}>Pairs Antagonistically With</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
                {ex.superset_with.map(id => <SupersetBadge key={id} id={id} allExercises={allExercises} />)}
              </div>
            </div>
          )}

          {/* Substitutes */}
          {ex.substitutes.length > 0 && (
            <div>
              <div style={{ fontSize: "9px", color: "#555", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "6px" }}>Can Substitute With</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
                {ex.substitutes.map(id => {
                  const sub = allExercises.find(e => e.id === id);
                  return sub ? <Tag key={id} color="#1A1A1A" textColor="#888">↔ {sub.name}</Tag> : null;
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────
// MAIN APP
// ─────────────────────────────────────────────

export default function ExerciseLibrary() {
  const [selectedPattern, setSelectedPattern] = useState("All");
  const [selectedEquipment, setSelectedEquipment] = useState("All");
  const [selectedId, setSelectedId] = useState(null);
  const [sortBy, setSortBy] = useState("pattern");
  const [searchQuery, setSearchQuery] = useState("");

  const filtered = useMemo(() => {
    let list = [...EXERCISES];
    if (selectedPattern !== "All") list = list.filter(e => e.pattern === selectedPattern);
    if (selectedEquipment !== "All") list = list.filter(e => e.equipment === selectedEquipment);
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      list = list.filter(e =>
        e.name.toLowerCase().includes(q) ||
        e.primary.some(m => m.toLowerCase().includes(q)) ||
        e.secondary.some(m => m.toLowerCase().includes(q)) ||
        e.pattern.toLowerCase().includes(q)
      );
    }
    if (sortBy === "pattern") list.sort((a, b) => a.pattern.localeCompare(b.pattern) || a.name.localeCompare(b.name));
    if (sortBy === "fatigue") list.sort((a, b) => b.fatigue_cost - a.fatigue_cost);
    if (sortBy === "recovery") list.sort((a, b) => b.recovery_hours - a.recovery_hours);
    if (sortBy === "name") list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
  }, [selectedPattern, selectedEquipment, sortBy, searchQuery]);

  const stats = useMemo(() => {
    const patterns = {};
    EXERCISES.forEach(e => { patterns[e.pattern] = (patterns[e.pattern] || 0) + 1; });
    return patterns;
  }, []);

  return (
    <div style={{
      minHeight: "100vh",
      background: "#080808",
      color: "#F0EDE6",
      fontFamily: "'DM Mono', 'Courier New', monospace",
    }}>
      {/* Header */}
      <div style={{
        background: "#0A0A0A",
        borderBottom: "1px solid #181818",
        padding: "24px 20px 16px",
        position: "sticky",
        top: 0,
        zIndex: 10,
      }}>
        <div style={{ marginBottom: "14px" }}>
          <div style={{ fontSize: "9px", color: "#333", letterSpacing: "3px", textTransform: "uppercase", marginBottom: "4px" }}>
            Adaptive Workout System
          </div>
          <div style={{ fontSize: "18px", fontWeight: "700", letterSpacing: "-0.5px", color: "#F0EDE6" }}>
            Exercise Library
          </div>
          <div style={{ fontSize: "10px", color: "#444", marginTop: "2px" }}>
            {EXERCISES.length} exercises · seeded from Strong data · v1
          </div>
        </div>

        {/* Search */}
        <input
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          placeholder="Search by name, muscle, pattern..."
          style={{
            width: "100%",
            background: "#111",
            border: "1px solid #222",
            color: "#F0EDE6",
            padding: "9px 12px",
            fontSize: "11px",
            borderRadius: "2px",
            marginBottom: "12px",
            outline: "none",
            boxSizing: "border-box",
            fontFamily: "inherit",
          }}
        />

        {/* Filter row */}
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "8px" }}>
          {["All", ...ALL_PATTERNS].map(p => (
            <button
              key={p}
              onClick={() => setSelectedPattern(p)}
              style={{
                background: selectedPattern === p ? "#E8FF47" : "#111",
                border: `1px solid ${selectedPattern === p ? "#E8FF47" : "#1E1E1E"}`,
                color: selectedPattern === p ? "#080808" : "#555",
                padding: "4px 10px",
                fontSize: "9px",
                letterSpacing: "0.8px",
                textTransform: "uppercase",
                cursor: "pointer",
                borderRadius: "2px",
                fontFamily: "inherit",
                fontWeight: selectedPattern === p ? "700" : "400",
              }}
            >
              {p === "All" ? `All (${EXERCISES.length})` : p}
            </button>
          ))}
        </div>

        {/* Equipment + Sort */}
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
          {["All", ...ALL_EQUIPMENT].map(eq => (
            <button
              key={eq}
              onClick={() => setSelectedEquipment(eq)}
              style={{
                background: selectedEquipment === eq ? "#1E1E1E" : "transparent",
                border: `1px solid ${selectedEquipment === eq ? "#333" : "#181818"}`,
                color: selectedEquipment === eq ? "#F0EDE6" : "#444",
                padding: "3px 9px",
                fontSize: "9px",
                cursor: "pointer",
                borderRadius: "2px",
                fontFamily: "inherit",
              }}
            >
              {eq}
            </button>
          ))}
          <div style={{ marginLeft: "auto", display: "flex", gap: "4px", alignItems: "center" }}>
            <span style={{ fontSize: "9px", color: "#333", textTransform: "uppercase", letterSpacing: "1px" }}>Sort</span>
            {["pattern", "fatigue", "recovery", "name"].map(s => (
              <button
                key={s}
                onClick={() => setSortBy(s)}
                style={{
                  background: sortBy === s ? "#1A1A1A" : "transparent",
                  border: "none",
                  color: sortBy === s ? "#888" : "#333",
                  padding: "3px 8px",
                  fontSize: "9px",
                  cursor: "pointer",
                  borderRadius: "2px",
                  fontFamily: "inherit",
                  textTransform: "capitalize",
                }}
              >
                {s}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Legend */}
      <div style={{
        padding: "10px 20px",
        borderBottom: "1px solid #111",
        display: "flex",
        gap: "16px",
        flexWrap: "wrap",
        alignItems: "center",
      }}>
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          {Object.entries(FATIGUE_LABELS).map(([k, v]) => (
            <div key={k} style={{ display: "flex", alignItems: "center", gap: "4px" }}>
              <div style={{ width: "3px", height: "12px", background: FATIGUE_COLORS[k], borderRadius: "1px" }} />
              <span style={{ fontSize: "8px", color: "#444" }}>{v}</span>
            </div>
          ))}
        </div>
        <div style={{ marginLeft: "auto", fontSize: "8px", color: "#333" }}>
          ● Primary muscle  ○ Secondary  · Left border = fatigue cost
        </div>
      </div>

      {/* Cards */}
      <div style={{ padding: "12px 20px 40px", display: "flex", flexDirection: "column", gap: "6px" }}>
        {filtered.length === 0 && (
          <div style={{ textAlign: "center", padding: "40px", color: "#333", fontSize: "12px" }}>
            No exercises match — try a different filter
          </div>
        )}

        {/* Group by pattern when sorting by pattern */}
        {sortBy === "pattern" ? (() => {
          const groups = {};
          filtered.forEach(e => {
            if (!groups[e.pattern]) groups[e.pattern] = [];
            groups[e.pattern].push(e);
          });
          return Object.entries(groups).map(([pattern, exs]) => (
            <div key={pattern}>
              <div style={{
                fontSize: "9px",
                color: "#333",
                textTransform: "uppercase",
                letterSpacing: "2px",
                padding: "12px 0 6px",
                borderBottom: "1px solid #141414",
                marginBottom: "6px",
              }}>
                {pattern} · {exs.length}
              </div>
              {exs.map(ex => (
                <div key={ex.id} style={{ marginBottom: "6px" }}>
                  <ExerciseCard
                    ex={ex}
                    allExercises={EXERCISES}
                    isSelected={selectedId === ex.id}
                    onSelect={setSelectedId}
                  />
                </div>
              ))}
            </div>
          ));
        })() : filtered.map(ex => (
          <ExerciseCard
            key={ex.id}
            ex={ex}
            allExercises={EXERCISES}
            isSelected={selectedId === ex.id}
            onSelect={setSelectedId}
          />
        ))}
      </div>

      {/* Footer */}
      <div style={{
        borderTop: "1px solid #111",
        padding: "14px 20px",
        fontSize: "9px",
        color: "#2A2A2A",
        lineHeight: "1.8",
      }}>
        No barbell deadlifts, good mornings, or other high-injury-risk lifts included by design.<br />
        Weights seeded from Strong CSV · Adjust per session as needed · Recovery windows are minimums
      </div>
    </div>
  );
}
