import type { DisplayOpts, UserPrefs } from "./words.ts";

export const defaultDisplayOpts: DisplayOpts = {
  color: "tone",
  contours: false,
  wordUnderlines: true,
  wholeLineLit: false,
  textStep: 1,
  thinHanzi: false,
};

export const defaultUserPrefs: UserPrefs = {
  strictness: "normal",
  heritage_tolerance: false,
  reading_mode: "both",
  display_opts: defaultDisplayOpts,
  voice_ref: null,
  audience_preset: null,
  onboarding_completed: false,
  focus_node_ids: [],
  avatar_id: null,
  journey_marks: {},
  updated_at: null,
};
