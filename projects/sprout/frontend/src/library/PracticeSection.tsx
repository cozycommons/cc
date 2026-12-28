import { useMemo, useState } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Button } from "@ui-sdk/react/button";
import { SlidersHorizontal } from "lucide-react";
import type { Lane, MinimalPair, PhrasePack } from "../api";
import { SpeakView } from "../components/SpeakView";
import { ToneMirrorView } from "../components/ToneMirrorView";
import { phraseIn } from "../languages";
import { useLevels } from "../level/useLevels";

interface TonePhrase {
  hanzi: string;
  reading: string;
  units: [string, string][];
}

const fallbackPhrases: Record<Lane, TonePhrase> = {
  cantonese: {
    hanzi: "你講乜嘢呀？",
    reading: "nei5 gong2 mat1 je5 aa3",
    units: [["你", "nei5"], ["講", "gong2"], ["乜", "mat1"], ["嘢", "je5"], ["呀", "aa3"]],
  },
  mandarin: {
    hanzi: "你說什麼？",
    reading: "nǐ shuō shén me",
    units: [["你", "nǐ"], ["說", "shuō"], ["什", "shén"], ["麼", "me"]],
  },
};

export interface PracticeSectionProps {
  lane: Lane;
  bridgeVisible: boolean;
  packs: PhrasePack[];
  packSourceLabel: string;
  minimalPairs: MinimalPair[];
  onBridgeChange: (visible: boolean) => Promise<void>;
  onOpenOnboarding: () => void;
  onImportPack: (packId: string, itemId?: string) => Promise<void>;
  onWarmPack: (pack: PhrasePack) => void;
}

export function PracticeSection({
  lane,
  bridgeVisible,
  packs,
  packSourceLabel,
  minimalPairs,
  onBridgeChange,
  onOpenOnboarding,
  onImportPack,
  onWarmPack,
}: PracticeSectionProps) {
  const [view, setView] = useState("phrases");
  const { plan, newWordsWait } = useLevels();
  /** While new words wait, the level before comes back. */
  const startBand = plan && Math.max(1, plan.missions - (newWordsWait ? 1 : 0));
  const [picked, setPicked] = useState<{ lane: Lane; phrase: TonePhrase } | null>(null);
  const defaultPhrase = useMemo<TonePhrase>(() => {
    const first = packs[0]?.items[0];
    if (!first) return fallbackPhrases[lane];
    const { text: hanzi, reading, units } = phraseIn(first, lane);
    return { hanzi, reading, units };
  }, [packs, lane]);

  return (
    <Tabs value={view} onValueChange={(next) => setView(next ?? "phrases")}>
      <div className="sp-row sp-row--between sf-practice-bar">
        <TabsList className="sp-seg" aria-label="Practice">
          <TabsTab value="phrases">Phrases</TabsTab>
          <TabsTab value="tone">Tone Mirror</TabsTab>
        </TabsList>
        <div className="sp-row">
          <label className="sp-switch-label">
            HK ↔ TW Bridge
            <Switch className="sp-switch" checked={bridgeVisible} onCheckedChange={onBridgeChange}>
              <SwitchThumb className="sp-switch-thumb" />
            </Switch>
          </label>
          <Button className="sp-btn sp-btn--ghost" onClick={onOpenOnboarding}>
            <SlidersHorizontal size={16} aria-hidden="true" /> Check my level
          </Button>
        </div>
      </div>
      <TabsPanel value="phrases">
        <SpeakView
          lane={lane}
          bridgeVisible={bridgeVisible}
          packs={packs}
          packSourceLabel={packSourceLabel}
          minimalPairs={minimalPairs}
          startBand={startBand}
          onImportPack={onImportPack}
          onSelectTonePhrase={(hanzi, reading, units) => {
            setPicked({ lane, phrase: { hanzi, reading, units } });
            setView("tone");
          }}
          onWarmPack={onWarmPack}
        />
      </TabsPanel>
      <TabsPanel value="tone">
        <ToneMirrorView lane={lane} phrase={picked?.lane === lane ? picked.phrase : defaultPhrase} />
      </TabsPanel>
    </Tabs>
  );
}
