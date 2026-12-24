import type { CSSProperties } from "react";
import type { AvatarId } from "../../src/contracts/table.ts";
import type { UserPrefs } from "../../src/contracts/words.ts";
import { SproutCritter, type CritterMood } from "./original/sprout-critters";

export const avatarIds: readonly AvatarId[] = [
  "red-panda", "brown-bear", "formosan-bear", "calico-cat", "shiba", "panda", "frog", "bunny",
];

export const companionOf = (prefs: UserPrefs): AvatarId => prefs.avatar_id ?? avatarIds[0];

const ART_GRID = 16;

interface AvatarProps {
  id: AvatarId;
  size: 20 | 36 | 40 | 56 | 72 | 96 | 128;
  mood?: CritterMood;
  label?: string;
}

export function Avatar({ id, size, mood = "idle", label }: AvatarProps) {
  const sprite = Math.floor((size * 0.9) / ART_GRID) * ART_GRID;
  return (
    <span
      className="sf-avatar"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-critter={id}
      data-mood={mood}
      style={{ "--size": `${size}px`, "--sprite": `${Math.max(ART_GRID, sprite)}px` } as CSSProperties}
    >
      <SproutCritter id={id} mood={mood} />
    </span>
  );
}

interface AvatarPickerProps {
  legend: string;
  value: AvatarId;
  onPick: (id: AvatarId) => void;
}

export function AvatarPicker({ legend, value, onPick }: AvatarPickerProps) {
  return (
    <fieldset className="sf-avatars">
      <legend>{legend}</legend>
      {avatarIds.map((id) => (
        <label key={id} data-checked={value === id}>
          <input type="radio" name="avatar" checked={value === id} onChange={() => onPick(id)} />
          <Avatar id={id} size={56} mood={value === id ? "cheer" : "idle"} label={id.replace("-", " ")} />
        </label>
      ))}
    </fieldset>
  );
}
