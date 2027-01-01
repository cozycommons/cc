import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { ChevronDown } from "lucide-react";
import { Verdict } from "../../../src/contracts/speech.ts";
import { ContourPlot } from "./ContourPlot";
import type { TurnOutcome } from "./machine";
import { verdictMark } from "./SyllableRow";

export function ToneCoachCard({ outcome, onHold }: { outcome: TurnOutcome; onHold: () => void }) {
  const { result, contour } = outcome;
  const rows = result.syllables.filter((row) => row.verdict !== "green" || row.note);
  const mistakes = result.amber + result.red;
  return (
    <section className="sh-coach" aria-labelledby="tone-coach-heading" onPointerDown={onHold} onFocus={onHold}>
      <div className="sh-coach-head">
        <h3 id="tone-coach-heading">Tone Coach</h3>
        {result.accuracy !== null && <strong>{Math.round(result.accuracy * 100)}%</strong>}
      </div>
      <ContourPlot contour={contour} chars={result.syllables.map((row) => row.char)} />
      <ul className="sh-counts" aria-label="Syllable counts">
        {Verdict.options.filter((verdict) => result[verdict] > 0).map((verdict) => (
          <li key={verdict} data-verdict={verdict}>
            <span className="sh-badge" aria-hidden="true">{verdictMark[verdict].icon}</span>
            {result[verdict]} {verdictMark[verdict].name}
          </li>
        ))}
      </ul>
      {rows.length > 0 && (
        <Collapsible className="sh-mistakes">
          <CollapsibleTrigger className="sh-mistakes-toggle" onClick={onHold}>
            {mistakes > 0 ? "Your mistakes" : "Notes"}
            <ChevronDown size={18} aria-hidden="true" />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <table>
              <thead>
                <tr><th scope="col">Hanzi</th><th scope="col">You said</th><th scope="col">Should be</th></tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.index} data-verdict={row.verdict}>
                    <th scope="row">
                      <span className="sh-badge" aria-label={verdictMark[row.verdict].name}>{verdictMark[row.verdict].icon}</span>
                      {row.char}
                    </th>
                    <td>
                      {row.heardReading ?? "—"}
                      {row.note && !(row.verdict === "red" && row.heardReading) && <small>{row.note}</small>}
                    </td>
                    <td>{row.reading}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </section>
  );
}
