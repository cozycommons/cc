// Sprint Start and Cozy Chefs are plain JavaScript in the shared web app.
declare module "*/sprint/sound.js" {
  export const sound: { say(words: string): void; gun(delay: number): { at: number; cancel(): void }; hush(): void };
  export function unlockSound(): Promise<boolean>;
}
declare module "*/sprint/starter.js" {
  import type { sound } from "*/sprint/sound.js";
  export function planStart(settings: { ready: number; hold: string }): { ready: number; marks: number; set: number };
  export function runStart(plan: ReturnType<typeof planStart>, out: typeof sound, onPhase: (phase: "ready" | "marks" | "set" | "go", at?: number) => void): () => void;
}
declare module "*/sprint/trackScene.js" {
  export function drawRace(px: unknown, frame: unknown): void;
}
declare module "*/chefs/PixelStage.jsx" {
  export function PixelCanvas(props: { draw: (px: unknown, frame: unknown) => void; frame: object; bump?: string; label: string }): React.ReactElement;
}
