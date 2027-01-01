import { lineIds, type Line, type LineSource } from "../../../src/contracts/levels.ts";
import { levelName } from "../../../src/levels/start.ts";
import { levelPicture, Picture } from "../onboarding/pictures";
import { useLevels } from "./useLevels";
import "./level.css";

const lineNames: Record<Line, string> = { ear: "Listening", mouth: "Speaking", tune: "Tones", eyes: "Reading" };
const sourceNames: Record<LineSource, string> = { measured: "Checked", told: "You told us", unknown: "Not checked yet" };

/** The level a learner sees is what they have shown people. The other lines say only where they came from. */
export function LevelLines() {
  const { levels } = useLevels();
  if (!levels) return null;
  const { mouth } = levels.lines;
  const level = mouth.source === "unknown" ? 0 : mouth.level;
  return (
    <div className="lv-now">
      <Picture id={levelPicture(level)} />
      <div>
        <strong>{levelName(level)}</strong>
        <dl>
          {lineIds.map((line) => (
            <div key={line}>
              <dt>{lineNames[line]}</dt>
              <dd>{sourceNames[levels.lines[line].source]}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
