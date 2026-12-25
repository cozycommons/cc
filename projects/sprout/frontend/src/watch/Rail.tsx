import { Button } from "@ui-sdk/react/button";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@ui-sdk/react/menu";
import { Toggle } from "@ui-sdk/react/toggle";
import { ALargeSmall, Bookmark, Mic, RotateCcw } from "lucide-react";

export const speeds = [1.5, 1.25, 1, 0.85, 0.75, 0.5] as const;
export type Speed = (typeof speeds)[number];

interface RailProps {
  looping: boolean;
  readings: boolean;
  speed: Speed;
  lineSaved: boolean;
  canShadow: boolean;
  onLoop: () => void;
  onReadings: () => void;
  onSpeed: (speed: Speed) => void;
  onSaveLine: () => void;
  onShadow: () => void;
}

export function Rail({
  looping,
  readings,
  speed,
  lineSaved,
  canShadow,
  onLoop,
  onReadings,
  onSpeed,
  onSaveLine,
  onShadow,
}: RailProps) {
  return (
    <div className="wt-rail">
      <Toggle className="wt-rail-btn" aria-label="Loop this line" pressed={looping} onPressedChange={onLoop}>
        <RotateCcw size={21} aria-hidden="true" />
      </Toggle>
      <Toggle className="wt-rail-btn" aria-label="Show readings" pressed={readings} onPressedChange={onReadings}>
        <ALargeSmall size={24} aria-hidden="true" />
      </Toggle>
      <Menu modal={false}>
        <MenuTrigger className="wt-rail-btn wt-speed" aria-label={`Speed ${speed}×`}>{speed}×</MenuTrigger>
        <MenuContent className="wt-speeds" side="left" align="center" sideOffset={8}>
          <MenuRadioGroup
            aria-label="Speed"
            value={String(speed)}
            onValueChange={(value) => {
              const next = speeds.find((option) => String(option) === value);
              if (next) onSpeed(next);
            }}
          >
            {speeds.map((option) => (
              <MenuRadioItem key={option} value={String(option)}>{option}×</MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
      <Toggle className="wt-rail-btn" aria-label="Save sentence" pressed={lineSaved} onPressedChange={onSaveLine}>
        <Bookmark size={21} aria-hidden="true" />
      </Toggle>
      {canShadow && (
        <Button className="wt-rail-btn" aria-label="Say this line" onClick={onShadow}>
          <Mic size={21} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
