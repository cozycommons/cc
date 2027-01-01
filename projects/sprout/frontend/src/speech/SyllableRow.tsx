import type { CSSProperties } from "react";
import type { SyllableVerdict, Verdict } from "../../../src/contracts/speech.ts";
import type { DisplayOpts, ReadingMode } from "../../../src/contracts/words.ts";
import { langTag } from "../languages";
import type { ShadowRequest } from "../shell";
import { toneColor } from "../tone/palette";

export const verdictMark: Record<Verdict, { icon: string; name: string }> = {
  green: { icon: "✓", name: "right" },
  amber: { icon: "~", name: "tone off" },
  red: { icon: "✕", name: "wrong sound" },
  unclear: { icon: "?", name: "unclear" },
};

interface SyllableRowProps {
  request: ShadowRequest;
  readingMode: ReadingMode;
  opts: DisplayOpts;
  hidden: boolean;
  sweepMs: number | null;
  verdicts: readonly SyllableVerdict[] | null;
}

export function SyllableRow({ request, readingMode, opts, hidden, sweepMs, verdicts }: SyllableRowProps) {
  const { lane, syllables } = request;
  const leadMs = request.audio?.leadMs ?? 0;
  if (syllables.length === 0) return <p className="sh-plain">{request.text}</p>;
  return (
    <ol
      className="sh-line"
      lang={langTag(lane)}
      aria-label={hidden ? "Hidden line" : request.text}
      data-reading={readingMode}
      data-sweep={sweepMs !== null}
      data-long={syllables.length > 10}
    >
      {syllables.map((syllable, index) => {
        const verdict = verdicts?.[index]?.verdict;
        const even = (index / syllables.length) * Math.max(0, (sweepMs ?? 0) - leadMs);
        const at = sweepMs === null ? 0 : leadMs + (syllable.startMs ?? even);
        const tone = opts.color === "tone" && !verdicts ? toneColor(lane, syllable.tone) : undefined;
        return (
          <li key={index} data-verdict={verdict} style={{ "--at": `${Math.round(at)}ms`, "--tone": tone } as CSSProperties}>
            <span className="sh-reading">{hidden ? "" : syllable.reading}</span>
            <span className="sh-char">{hidden ? "" : syllable.char}</span>
            <span className="sh-mark" aria-hidden="true">{verdict ? verdictMark[verdict].icon : ""}</span>
            {verdict && <span className="sh-hidden">{verdictMark[verdict].name}</span>}
          </li>
        );
      })}
    </ol>
  );
}
