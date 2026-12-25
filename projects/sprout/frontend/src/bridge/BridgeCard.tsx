import { Fragment, type CSSProperties } from "react";
import { Button } from "@ui-sdk/react/button";
import { AlertTriangle, ArrowLeftRight, ChevronDown, ChevronUp, Sparkles } from "lucide-react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { DisplayOpts } from "../../../src/contracts/words.ts";
import { toneColor } from "../tone/palette";
import { RubyText, RubyWord } from "../tone/RubyText";
import { splitBridgeSide, type BridgeEntry, type BridgeKind, type BridgeSide } from "./entries";
import { useBridgeVisible } from "./prefs";
import "./bridge.css";

export interface BridgeCardProps {
  entry: BridgeEntry;
  currentLane: LaneType;
  opts: DisplayOpts;
  variant?: "popover" | "inspector";
  visible?: boolean;
  onVisibleChange?: (visible: boolean) => void;
}

const badgeTone: Record<BridgeKind, "warn" | "info" | "shift"> = {
  false_friend: "warn",
  regional: "info",
  taiwan_reading: "warn",
  tone_shift: "shift",
  particle: "info",
  cognate: "shift",
};

function SideDisplay({
  lane,
  side,
  opts,
  entryId,
}: {
  lane: LaneType;
  side: BridgeSide;
  opts: DisplayOpts;
  entryId: string;
}) {
  const parts = splitBridgeSide(lane, side);
  const hasRuby = parts.every((part) => part.syllables !== null);

  if (!hasRuby) {
    const tokens = side.reading.split(/\s+/);
    const toneOf = (token: string) => {
      if (lane === "cantonese") {
        const digit = Number(token.at(-1));
        return Number.isInteger(digit) && digit >= 1 && digit <= 6 ? digit : 0;
      }
      const nfd = token.normalize("NFD");
      if (nfd.includes("\u0304")) return 1;
      if (nfd.includes("\u0301")) return 2;
      if (nfd.includes("\u030c")) return 3;
      if (nfd.includes("\u0300")) return 4;
      return 5;
    };

    return (
      <div className="br-fallback">
        <strong className="br-hanzi" lang={lane === "cantonese" ? "zh-HK" : "zh-TW"}>{side.text}</strong>
        <span className="br-reading-row">
          {tokens.map((token, index) => {
            const tone = toneOf(token);
            const style = opts.color === "tone" && tone > 0 ? ({ "--tone": toneColor(lane, tone) } as CSSProperties) : undefined;
            return (
              <span key={index} className="br-reading-token" style={style}>
                {token}
              </span>
            );
          })}
        </span>
      </div>
    );
  }

  return (
    <RubyText opts={{ ...opts, textStep: 0, wordUnderlines: false }} readingMode="both">
      <span className="br-ruby-line">
        {parts.map((part, index) => (
          <Fragment key={`${entryId}-${lane}-${index}`}>
            {index > 0 && <span className="br-slash" aria-hidden="true">/</span>}
            <RubyWord lane={lane} word={{ id: `${entryId}-${lane}-${index}`, text: part.text, syllables: part.syllables! }} />
          </Fragment>
        ))}
      </span>
    </RubyText>
  );
}

export function BridgeCard({
  entry,
  currentLane,
  opts,
  variant = "inspector",
  visible: controlledVisible,
  onVisibleChange,
}: BridgeCardProps) {
  const [storedVisible, setStoredVisible] = useBridgeVisible();
  const visible = controlledVisible ?? storedVisible;
  const setVisible = onVisibleChange ?? setStoredVisible;
  const otherLane: LaneType = currentLane === "cantonese" ? "mandarin" : "cantonese";
  const otherSide = otherLane === "mandarin" ? entry.mando : entry.canto;
  const severity = badgeTone[entry.kind];

  if (!visible) {
    return (
      <div className="br-collapsed" data-variant={variant} data-testid="bridge-card-collapsed">
        <Button
          className="br-collapsed-btn"
          aria-expanded="false"
          onClick={() => setVisible(true)}
        >
          <ArrowLeftRight size={15} aria-hidden="true" />
          <span className="br-collapsed-title">HK ↔ TW Bridge</span>
          <span className="br-collapsed-preview" lang={otherLane === "mandarin" ? "zh-TW" : "zh-HK"}>
            {otherSide.text} <small>{otherSide.reading}</small>
          </span>
          <ChevronDown size={15} className="br-chevron" aria-hidden="true" />
        </Button>
      </div>
    );
  }

  return (
    <section
      className="br-card"
      data-variant={variant}
      data-kind={entry.kind}
      aria-label="HK ↔ TW Bridge"
      data-testid="bridge-card"
    >
      <header className="br-head">
        <span className="br-title">
          <ArrowLeftRight size={14} aria-hidden="true" />
          HK ↔ TW Bridge
        </span>
        <Button
          className="br-hide"
          aria-expanded="true"
          aria-label="Hide HK ↔ TW Bridge"
          onClick={() => setVisible(false)}
        >
          Hide
          <ChevronUp size={14} aria-hidden="true" />
        </Button>
      </header>

      <div className="br-sides">
        <div className="br-side" data-lane="cantonese" data-current={currentLane === "cantonese"}>
          <span className="br-lane-tag">Cantonese (HK)</span>
          <SideDisplay lane="cantonese" side={entry.canto} opts={opts} entryId={entry.id} />
        </div>
        <div className="br-side" data-lane="mandarin" data-current={currentLane === "mandarin"}>
          <span className="br-lane-tag">Taiwan Mandarin (TW)</span>
          <SideDisplay lane="mandarin" side={entry.mando} opts={opts} entryId={entry.id} />
        </div>
      </div>

      <p className="br-badge" data-severity={severity}>
        {severity === "warn" ? (
          <AlertTriangle size={14} aria-hidden="true" />
        ) : (
          <Sparkles size={14} aria-hidden="true" />
        )}
        <span>{entry.badge}</span>
      </p>

      {entry.note && variant === "inspector" && <p className="br-note">{entry.note}</p>}
    </section>
  );
}
