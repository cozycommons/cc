// Kept apart from the rest, because the page needs these and nothing else of the Worker.
export const SLO_MS = 10_000;
export const TIMED_STAGES = ["connect", "auth", "manifest", "download", "warm"] as const;
export const THAW_PHASES = ["queue", "first_byte", "transfer"] as const;
