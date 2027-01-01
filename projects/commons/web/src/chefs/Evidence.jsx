import { FISH_SOURCES } from './fishEvidence.js';

const beef = 'https://ask.fsis.usda.gov/article/What-is-a-safe-internal-temperature-for-cooking-meat-and-poultry';
export const ovenGuidance = 'https://ask.fsis.usda.gov/article/What-oven-temperature-is-safe-for-cooking-meat-and-poultry';

export function BeefGuidance({ lowOven }) {
  return (
    <p className="cc-help">
      <a href={beef} target="_blank" rel="noreferrer">USDA home guidance</a> for beef steaks and roasts is
      145°F internally before removing from heat, then at least 3 minutes of rest.
      {lowOven && <> This oven setting is below the <a href={ovenGuidance} target="_blank" rel="noreferrer">USDA minimum of 325°F</a>.</>}
    </p>
  );
}

export function FishGuidance() {
  return (
    <p className="cc-help">
      <a href={FISH_SOURCES.fda} target="_blank" rel="noreferrer">FDA guidance</a> for most seafood is 145°F internally.
      Without a thermometer, cook fish until it separates easily with a fork.
    </p>
  );
}

export function Evidence({ personalized, lowOven, guidance, children }) {
  return (
    <div className="ch-evidence">
      <div><span className="cc-badge cc-badge--soft">Model estimate</span>
        {personalized && <> <span className="cc-badge cc-badge--soft">Personalized</span></>}
      </div>
      <p>These predictions estimate doneness. They don’t verify pasteurization.</p>
      {guidance ?? <BeefGuidance lowOven={lowOven} />}
      <details className="cc-accordion">
        <summary>Why this works</summary>
        <div className="cc-accordion__content">
          {children}
          <a href="/chefs/science" target="_blank" rel="noreferrer">Science &amp; Sources</a>
        </div>
      </details>
    </div>
  );
}
