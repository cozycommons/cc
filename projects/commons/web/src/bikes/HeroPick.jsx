import React from 'react';
import { ArrowRight, Bike, Navigation, Zap } from 'lucide-react';
import { isFaster, mapsDirectionsUrl, mins, totalMin } from './live.js';
import { arrivalOdds, Counts, OddsPill, StationWarnings, VerdictPill, verdictOf } from './StationParts.jsx';

// The answer first: where to go, how long in all, and whether it will still be there.
export default function HeroPick({ station, need, here = false, why = null, onInspect }) {
  const walk = mins(station.walk_min);
  const total = totalMin(station);
  const waits = isFaster(station.walk_min, total);
  const [time, unit] = mins(total).split(' ');
  return (
    <article className={`bk-hero bk-tone--${verdictOf(station, true).tone}`} aria-label={`Best pick: ${station.station}`}>
      <div className="bk-hero__top">
        <div className="bk-hero__name">
          <p className="bk-hero__kicker"><VerdictPill station={station} waitHere /><span>Best pick</span></p>
          <h2>{station.station}</h2>
        </div>
        <p className="bk-hero__time">
          <b>{time}</b>{unit && <span> {unit}</span>}
          <small>{total == null ? `${walk} walk, wait unknown` : waits ? `${here ? 'here' : `${walk} walk`} + likely wait` : here ? 'you are here' : 'walk'}</small>
        </p>
      </div>
      <OddsPill p={station.chance}>{arrivalOdds(station, need)}</OddsPill>
      <Counts station={station} need={need} />
      <StationWarnings station={station} />
      {why && <p className="bk-hero__why">{why}</p>}
      <div className="bk-hero__actions">
        <a className="bk-cta" href={mapsDirectionsUrl(station, { mode: need === 'dock' ? 'bicycling' : 'walking' })}
          target="_blank" rel="noopener noreferrer">
          <Navigation size={16} aria-hidden="true" /> Directions
        </a>
        <button type="button" className="bk-cta bk-cta--quiet" onClick={() => onInspect(station.station_id)}>
          Inspect <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}

// The other kind of bike from the same spot, one tap away: e-bike or whatever is there?
export function OtherBike({ result, onSwitch }) {
  const { best, need } = result;
  const electric = need === 'ebike';
  const Icon = electric ? Zap : Bike;
  const count = best ? (electric ? best.ebikes : best.bikes) : 0;
  return (
    <button type="button" className={`bk-other bk-other--${need}`} onClick={() => onSwitch(need)}>
      <Icon size={17} aria-hidden="true" />
      <span className="bk-other__body">
        <b>{electric ? 'E-bike instead' : 'Any bike instead'}</b>
        <span>{best ? `${count} at ${best.station} · ${arrivalOdds(best, need).toLowerCase()}` : 'None nearby soon'}</span>
      </span>
      {best && <span className="bk-other__time">{mins(totalMin(best))}</span>}
    </button>
  );
}
