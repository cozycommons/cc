import { useCallback, useSyncExternalStore } from "react";
import type { LaneType } from "../../../src/contracts/watch.ts";

const VISIBLE_KEY = "sprout:bridge:visible";
const LANES_KEY = "sprout:bridge:lanes";

type Listener = () => void;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readStudiedLanes(): LaneType[] {
  try {
    const raw = storage()?.getItem(LANES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is LaneType => value === "cantonese" || value === "mandarin");
  } catch {
    return [];
  }
}

export function recordStudiedLane(lane: LaneType): LaneType[] {
  const current = readStudiedLanes();
  if (current.includes(lane)) return current;
  const next = [...current, lane];
  try {
    storage()?.setItem(LANES_KEY, JSON.stringify(next));
  } catch {
    return next;
  }
  emit();
  return next;
}

export function syncStudiedLanes(lanes: readonly LaneType[]): LaneType[] {
  const merged = [...new Set([...readStudiedLanes(), ...lanes])];
  const prev = readStudiedLanes();
  if (merged.length === prev.length && merged.every((lane, index) => lane === prev[index])) return prev;
  try {
    storage()?.setItem(LANES_KEY, JSON.stringify(merged));
  } catch {
    return merged;
  }
  emit();
  return merged;
}

export function studiesBothLanes(): boolean {
  const lanes = readStudiedLanes();
  return lanes.includes("cantonese") && lanes.includes("mandarin");
}

export function readExplicitBridgePref(): boolean | null {
  try {
    const raw = storage()?.getItem(VISIBLE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

export function getBridgeVisible(): boolean {
  const explicit = readExplicitBridgePref();
  if (explicit !== null) return explicit;
  return studiesBothLanes();
}

export function setBridgeVisible(visible: boolean): void {
  try {
    storage()?.setItem(VISIBLE_KEY, visible ? "true" : "false");
  } catch {
    // Ignore storage write errors (e.g. private browsing quota).
  }
  emit();
}

export function clearBridgePrefs(): void {
  try {
    storage()?.removeItem(VISIBLE_KEY);
    storage()?.removeItem(LANES_KEY);
  } catch {
    // Ignore storage errors.
  }
  emit();
}

export function useBridgeVisible(): readonly [boolean, (next: boolean) => void] {
  const visible = useSyncExternalStore(subscribe, getBridgeVisible, () => false);
  const update = useCallback((next: boolean) => {
    setBridgeVisible(next);
  }, []);
  return [visible, update] as const;
}
