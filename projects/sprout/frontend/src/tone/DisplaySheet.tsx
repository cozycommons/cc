import { useId } from "react";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Button } from "@ui-sdk/react/button";
import { X } from "lucide-react";
import { readingName, type StarterLanguage } from "../languages";
import type { DisplayOpts, ReadingMode } from "../../../src/contracts/words.ts";
import type { AvatarId } from "../../../src/contracts/table.ts";
import { AvatarPicker } from "../Avatar";
import { LevelLines } from "../level/LevelLines";
import { Surface } from "../theme/Surface";
import type { SurfaceName } from "./palette";
import { RubyText, RubyWord, type RubyWordData } from "./RubyText";
import { ToneLegend } from "./ToneLegend";

export interface DisplaySheetProps {
  open: boolean;
  surface: SurfaceName;
  lane: StarterLanguage;
  opts: DisplayOpts;
  readingMode: ReadingMode;
  onOpenChange: (open: boolean) => void;
  onOptsChange: (patch: Partial<DisplayOpts>) => void;
  onReadingModeChange: (mode: ReadingMode) => void;
  avatar: AvatarId;
  onAvatarChange: (id: AvatarId) => void;
  onCheckLevel: () => void;
}

const samples: Record<StarterLanguage, readonly RubyWordData[]> = {
  cantonese: [
    { id: "actually", text: "其實", syllables: [{ char: "其", reading: "kei4", tone: 4 }, { char: "實", reading: "sat6", tone: 6 }] },
    { id: "i", text: "我", syllables: [{ char: "我", reading: "ngo5", tone: 5 }] },
    { id: "want", text: "想", syllables: [{ char: "想", reading: "soeng2", tone: 2 }] },
    { id: "eat", text: "食", syllables: [{ char: "食", reading: "sik6", tone: 6 }] },
  ],
  mandarin: [
    { id: "actually", text: "其實", syllables: [{ char: "其", reading: "qí", tone: 2 }, { char: "實", reading: "shí", tone: 2 }] },
    { id: "i", text: "我", syllables: [{ char: "我", reading: "wǒ", tone: 3 }] },
    { id: "want", text: "想", syllables: [{ char: "想", reading: "xiǎng", tone: 3 }] },
    { id: "eat", text: "吃", syllables: [{ char: "吃", reading: "chī", tone: 1 }] },
  ],
};

const readingModes: readonly ReadingMode[] = ["both", "reading", "hanzi"];
const textSteps: readonly DisplayOpts["textStep"][] = [0, 1, 2, 3];
const textStepNames = ["Small", "Medium", "Large", "Extra large"];
const toggles = [
  ["contours", "Tone shapes"],
  ["wordUnderlines", "Underline words"],
  ["wholeLineLit", "Keep the whole line lit"],
  ["thinHanzi", "Thinner characters"],
] as const satisfies readonly (readonly [keyof DisplayOpts, string])[];

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  const id = useId();
  return (
    <div className="sf-setting">
      <label htmlFor={id}>{label}</label>
      <Switch id={id} className="sf-switch" checked={checked} onCheckedChange={onChange}>
        <SwitchThumb className="sf-switch-thumb" />
      </Switch>
    </div>
  );
}

export function DisplaySheet({
  open,
  surface,
  lane,
  opts,
  readingMode,
  onOpenChange,
  onOptsChange,
  onReadingModeChange,
  avatar,
  onAvatarChange,
  onCheckLevel,
}: DisplaySheetProps) {
  const romanization = readingName(lane);
  const readingNames: Record<ReadingMode, string> = { both: "Both", reading: romanization, hanzi: "Characters" };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="sf-scrim" />
      <DialogContent className="sf-sheet">
        <Surface name={surface} className="sf-sheet-body">
          <div className="sf-sheet-head">
            <DialogTitle>Settings</DialogTitle>
            <DialogClose className="sf-icon-btn" aria-label="Close settings">
              <X size={20} aria-hidden="true" />
            </DialogClose>
          </div>
          <LevelLines />
          <Button className="sf-btn" onClick={onCheckLevel}>Check my level</Button>
          <ToneLegend lane={lane} />
          <div className="sf-preview">
            <RubyText opts={opts} readingMode={readingMode}>
              {samples[lane].map((word) => (
                <RubyWord key={word.id} lane={lane} word={word} />
              ))}
            </RubyText>
          </div>
          <SegmentedControl
            className="sf-seg"
            aria-label="Show"
            value={readingMode}
            onValueChange={(value) => {
              const next = readingModes.find((mode) => mode === value);
              if (next) onReadingModeChange(next);
            }}
          >
            {readingModes.map((mode) => (
              <SegmentedControlItem key={mode} value={mode}>{readingNames[mode]}</SegmentedControlItem>
            ))}
          </SegmentedControl>
          <SegmentedControl
            className="sf-seg"
            aria-label="Text size"
            value={String(opts.textStep)}
            onValueChange={(value) => {
              const next = textSteps.find((step) => String(step) === value);
              if (next !== undefined) onOptsChange({ textStep: next });
            }}
          >
            {textSteps.map((step) => (
              <SegmentedControlItem key={step} value={String(step)} aria-label={textStepNames[step]}>
                <span className="sf-size" data-step={step}>A</span>
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          <div className="sf-settings">
            <Toggle
              label="Tone colors"
              checked={opts.color === "tone"}
              onChange={(checked) => onOptsChange({ color: checked ? "tone" : "none" })}
            />
            {toggles.map(([key, label]) => (
              <Toggle key={key} label={label} checked={opts[key]} onChange={(checked) => onOptsChange({ [key]: checked })} />
            ))}
          </div>
          <AvatarPicker legend="Your buddy" value={avatar} onPick={onAvatarChange} />
        </Surface>
      </DialogContent>
    </Dialog>
  );
}
