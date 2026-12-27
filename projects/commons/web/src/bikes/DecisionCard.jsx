import React from 'react';
import { Hourglass, Navigation } from 'lucide-react';
import { isFaster, isSafer, mapsDirectionsUrl, mins, totalMin } from './live.js';
import { arrivalOdds, OddsPill } from './StationParts.jsx';

function Side({ label, title, total, win, badge, children }) {
  return (
    <div className={`bk-decide__side${win ? ' is-win' : ''}`}>
      <p className="bk-decide__label">{label}{badge && <span className="bk-badge">{badge}</span>}</p>
      <b className="bk-decide__total">{total}</b>
      <p className="bk-decide__title">{title}</p>
      {children}
    </div>
  );
}

const about = (value) => (value == null ? '—' : `~${mins(value)}`);

// Stay or go, side by side, with directions to where it says to go.
// `move` is the best other station; `stay` is this one. `arrival` compares two places
// you could head to, instead of waiting where you stand.
export default function DecisionCard({ heading, summary, move, stay, need, arrival = false, moveWins, onSelect }) {
  const riding = move?.how === 'ride';
  const moveTotal = move ? totalMin(move) : null;
  const stayTotal = totalMin(stay);
  const moveBadge = isFaster(moveTotal, stayTotal) ? 'Faster' : arrival && isSafer(move, stay) ? 'Safer' : null;
  return (
    <section className="bk-decide" aria-label={arrival ? 'This station or a better bet' : 'Wait or move'}>
      <h3>{heading}</h3>
      {summary && <p className="bk-data">{summary}</p>}
      <div className="bk-decide__sides">
        {move && (
          <Side label={arrival ? 'Better bet' : 'Best move'} win={moveWins} badge={moveBadge}
            total={`${mins(moveTotal)}${arrival || moveTotal == null ? '' : ' total'}`}
            title={`${riding ? `Ride ${mins(move.travel_min)}` : `Walk ${mins(move.travel_min ?? move.walk_min)}`} → ${move.station}`}>
            {riding && <p className="bk-decide__note">+{mins(move.walk_back_min)} walk back</p>}
            <OddsPill p={move.chance}>{arrivalOdds(move, need)}</OddsPill>
          </Side>
        )}
        <Side label={arrival ? 'This station' : 'Wait here'} win={!moveWins && stayTotal != null}
          badge={isFaster(stayTotal, moveTotal) ? 'Faster' : null} total={about(stayTotal)}
          title={arrival ? `Walk ${mins(stay.walk_min)}` : stay.status === 'unknown' ? 'Not reporting'
            : stay.status === 'closed' ? 'Closed now' : stay.wait_min == null
            ? 'Rarely any at this hour' : `Next one in about ${mins(stay.wait_min)}`}>
          {arrival ? <OddsPill p={stay.chance}>{arrivalOdds(stay, need)}</OddsPill>
            : stayTotal != null && <p className="bk-decide__note"><Hourglass size={13} aria-hidden="true" /> Usual time at this hour</p>}
        </Side>
      </div>
      {move && (
        <div className="bk-hero__actions">
          <a className={`bk-cta${moveWins ? '' : ' bk-cta--quiet'}`} href={mapsDirectionsUrl(move, { mode: riding ? 'bicycling' : 'walking' })}
            target="_blank" rel="noopener noreferrer" aria-label={`Directions to ${move.station}`}>
            <Navigation size={16} aria-hidden="true" /> Directions
          </a>
          <button type="button" className="bk-cta bk-cta--quiet" onClick={() => onSelect(move.station_id)}>View station</button>
        </div>
      )}
    </section>
  );
}
