import React from 'react';
import { ArrowUpRight, Bike, Briefcase, ExternalLink, Home, MapPin, Navigation, SquareParking, X, Zap } from 'lucide-react';
import { mapsDirectionsUrl, mins, odds, reportedLabel } from './live.js';

const KEY = { bike: 'bikes', ebike: 'ebikes', dock: 'open_docks' };
const NOUN = { bike: 'bike', ebike: 'e-bike', dock: 'dock' };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function how(option, need) {
  if (option.how === 'here') return option.status !== 'available' ? 'Wait here' : need === 'dock' ? 'Dock here' : 'Take one here';
  if (option.how === 'ride') return `Ride ${mins(option.travel_min)}, walk ${mins(option.walk_back_min)} back`;
  return `Walk ${mins(option.travel_min)}`;
}

// The call, in a few words: take one, wait, or go where.
export function headline(result) {
  const { station: here, best, need } = result;
  if (here.status === 'available') return need === 'dock' ? 'Dock here' : 'Take one here';
  if (!best) return `No ${NOUN[need]} nearby soon`;
  if (best.station_id === here.station_id) return `Wait here, about ${mins(here.wait_min)}`;
  return need === 'dock' ? `Ride to ${best.station}` : `Walk to ${best.station}`;
}

function Option({ option, need, best, onSelect }) {
  const count = option[KEY[need]];
  const facts = [plural(count, NOUN[need]) + ' now'];
  if (option.how !== 'here' && option.chance != null && option.status === 'available') facts.push(`${odds(option.chance)} one is left`);
  if (option.how === 'here' && option.status !== 'available' && option.wait_min != null) facts.push(`next in about ${mins(option.wait_min)}`);
  if (option.status === 'unknown') facts.push('not reporting');
  const title = option.how === 'here' ? how(option, need) : option.station;
  const sub = option.how === 'here' ? facts.join(' · ') : `${how(option, need)} · ${facts.join(' · ')}`;
  const interactive = option.how !== 'here' && Boolean(onSelect);
  return (
    <li className={`bk-option${best ? ' is-best' : ''}`}>
      <i className={`bk-option__dot bk-verdict--${option.verdict?.tone ?? 'unknown'}`} aria-hidden="true" />
      {interactive ? (
        <button type="button" className="bk-option__body" onClick={() => onSelect(option.station_id)}>
          <b>{title}</b>
          <span>{sub}</span>
        </button>
      ) : (
        <div className="bk-option__body">
          <b>{title}</b>
          <span>{sub}</span>
        </div>
      )}
      <span className="bk-option__total" aria-label={`about ${mins(option.expected_min)} in all`}>
        {option.expected_min == null ? '—' : mins(option.expected_min)}
      </span>
    </li>
  );
}

// One line weighing the call against waiting here.
export function comparison(result) {
  const { station: here, best } = result;
  if (here.status === 'available' || !best) return null;
  if (best.station_id === here.station_id) return 'Nothing nearby is faster.';
  const total = `About ${mins(best.expected_min)} in all`;
  if (here.status === 'unknown') return `${total}. This station is not reporting.`;
  return here.expected_min == null ? `${total}. Here, rarely any at this hour.` : `${total}, vs about ${mins(here.expected_min)} waiting here.`;
}

// Action-first station card: live counts & trip/directions actions above the fold,
// plus expanded wait-vs-move comparison whenever this dock is empty, full, or risky.
export default function StationSheet({
  result, need, saved = {}, onSavePlace, onClose, onSelectStation, onStartHere, onPlan,
}) {
  const here = result.station;
  const classic = Math.max(0, here.bikes - here.ebikes);
  const place = { name: here.station, lat: here.lat, lng: here.lng, station: here.station_id };
  const isHome = saved.home?.name === place.name;
  const isWork = saved.work?.name === place.name;
  const needsFallback = here.status !== 'available' || (result.best && result.best.station_id !== here.station_id);
  const nearbyOptions = result.options.filter((o) => o.how !== 'here');
  const dirMode = need === 'dock' ? 'bicycling' : 'walking';

  return (
    <div className="bk-sheet__station" role="region" aria-label={`At ${here.station}`}>
      <div className="bk-sheet__head">
        <div className="bk-sheet__title">
          <h2>{here.station}</h2>
          <p className="bk-data">
            <span className={`bk-verdict-inline bk-verdict--${here.verdict?.tone ?? 'unknown'}`}>{headline(result)}</span>
            {here.reported_s != null && ` · ${reportedLabel(here.reported_s).toLowerCase()}`}
            {here.docks_disabled > 0 && ` · ${here.docks_disabled} broken`}
          </p>
        </div>
        <button type="button" className="bk-from__clear" onClick={onClose} aria-label="Close"><X size={18} aria-hidden="true" /></button>
      </div>

      <div className="bk-stats" aria-label="Live station counts">
        <div className={`bk-stat${need === 'bike' ? ' is-active' : ''}`}>
          <span className="bk-stat__val"><Bike size={15} aria-hidden="true" /><b>{classic}</b></span>
          <span>Classic</span>
        </div>
        <div className={`bk-stat${need === 'ebike' ? ' is-active' : ''}`}>
          <span className="bk-stat__val"><Zap size={15} aria-hidden="true" /><b>{here.ebikes}</b></span>
          <span>E-bikes</span>
        </div>
        <div className={`bk-stat${need === 'dock' ? ' is-active' : ''}`}>
          <span className="bk-stat__val"><SquareParking size={15} aria-hidden="true" /><b>{here.open_docks}</b></span>
          <span>Docks</span>
        </div>
      </div>

      <div className="bk-action-row">
        <button type="button" className="bk-chip-btn bk-chip-btn--primary" onClick={() => onPlan('to', place)}>
          <Navigation size={15} aria-hidden="true" /> Plan to
        </button>
        <button type="button" className="bk-chip-btn" onClick={() => onPlan('from', place)}>
          <ArrowUpRight size={15} aria-hidden="true" /> Plan from
        </button>
        <a className="bk-chip-btn" href={mapsDirectionsUrl(place, { mode: dirMode })} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={15} aria-hidden="true" /> Maps
        </a>
        <button type="button" className="bk-chip-btn" onClick={() => onStartHere(place)} title="Search nearby stations from here">
          <MapPin size={15} aria-hidden="true" /> Nearby
        </button>
      </div>

      {comparison(result) && <p className="bk-data bk-comparison">{comparison(result)}</p>}

      {needsFallback ? (
        <ol className="bk-options">
          {result.options.map((o) => (
            <Option key={o.station_id} option={o} need={need} best={o.station_id === result.best?.station_id}
              onSelect={onSelectStation} />
          ))}
        </ol>
      ) : nearbyOptions.length > 0 && (
        <details className="bk-alts bk-alts--station">
          <summary>Nearby alternatives ({nearbyOptions.length})</summary>
          <ol className="bk-options">
            {nearbyOptions.map((o) => (
              <Option key={o.station_id} option={o} need={need} best={false} onSelect={onSelectStation} />
            ))}
          </ol>
        </details>
      )}
      {onSavePlace && (
        <div className="bk-pin-slots" role="group" aria-label="Save station as Home or Work">
          <button type="button" className={`bk-slot-btn${isHome ? ' is-saved' : ''}`}
            aria-pressed={isHome}
            onClick={() => onSavePlace('home', isHome ? null : place)}>
            <Home size={13} aria-hidden="true" /> {isHome ? 'Pinned Home' : 'Set Home'}
          </button>
          <button type="button" className={`bk-slot-btn${isWork ? ' is-saved' : ''}`}
            aria-pressed={isWork}
            onClick={() => onSavePlace('work', isWork ? null : place)}>
            <Briefcase size={13} aria-hidden="true" /> {isWork ? 'Pinned Work' : 'Set Work'}
          </button>
        </div>
      )}
    </div>
  );
}
