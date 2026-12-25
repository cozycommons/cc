import type { CSSProperties } from "react";
import type { AvatarId } from "../../src/contracts/table.ts";
import type { UserPrefs } from "../../src/contracts/words.ts";
import { Critter, type CritterMood, type CritterReaction } from "./critters/Critter";

export const avatarIds: readonly AvatarId[] = [
  "red-panda", "brown-bear", "formosan-bear", "calico-cat", "shiba", "panda", "frog", "bunny",
];

export const companionOf = (prefs: UserPrefs): AvatarId => prefs.avatar_id ?? avatarIds[0];

export interface AvatarProps {
  id: AvatarId;
  size: number;
  mood?: CritterMood;
  label?: string;
  interactive?: boolean;
  reaction?: CritterReaction;
  reactKey?: number | string;
  onReact?: (kind: CritterReaction) => void;
}

export function Avatar({ id, size, mood = "idle", label, interactive, reaction, reactKey, onReact }: AvatarProps) {
  return (
    <span
      className="sf-avatar"
      role={label && !interactive ? "img" : undefined}
      aria-label={label && !interactive ? label : undefined}
      aria-hidden={label || interactive ? undefined : true}
      data-critter={id}
      data-mood={mood}
      style={{ "--size": `${size}px` } as CSSProperties}
    >
      <Critter
        id={id}
        mood={mood}
        crop={size <= 40 ? "head" : "bust"}
        interactive={interactive}
        label={label}
        reaction={reaction}
        reactKey={reactKey}
        onReact={onReact}
      />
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
          <Avatar id={id} size={72} mood={value === id ? "cheer" : "idle"} label={id.replace("-", " ")} />
        </label>
      ))}
    </fieldset>
  );
}
