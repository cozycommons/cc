import React, { useRef } from 'react';
import { ArrowUpRight, Bike, Briefcase, ChartColumn, Home, MapPin, Navigation, Route, SquareParking, X, Zap } from 'lucide-react';
import Conditions from './Conditions.jsx';
import DecisionCard from './DecisionCard.jsx';
import { isFaster, isSafer, legs, mapsDirectionsUrl, mins, odds, reportedLabel, totalMin, wayTo } from './live.js';
import StationHours from './StationHours.jsx';
import { arrivalOdds, Counts, NOUN, OddsPill, StationWarnings, VerdictPill } from './StationParts.jsx';

const KEY = { bike: 'bikes', ebike: 'ebikes', dock: 'open_docks' };
const HERE = { bike: 'Take a bike here', ebike: 'Take an e-bike here', dock: 'Dock here' };
const DOING = { bike: 'Getting a bike', ebike: 'Getting an e-bike', dock: 'Parking' };
const ICON = { bike: Bike, ebike: Zap, dock: SquareParking };
const ONE = { bike: 'a bike', ebike: 'an e-bike', dock: 'a dock' };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The call, in a few words: take one, wait, or go where.
export function headline(result) {
  const { station: here, best, need } = result;
  if (here.status === 'available') return HERE[need];
  // The best of a bad lot can be a station that rarely refills: do not send anyone there.
  if (!best || totalMin(best) == null) return `No ${NOUN[need]} nearby soon`;
  if (best.station_id === here.station_id) return `Wait here for ${ONE[need]}, about ${mins(here.wait_min)}`;
  return need === 'dock' ? `Ride to ${best.station}` : `Walk to ${best.station}`;
}

function Option({ option, need, onSelect }) {
  const riding = option.how === 'ride';
  const [go, back] = legs(riding ? [option.travel_min, option.walk_back_min] : [option.travel_min], totalMin(option));
  const facts = [
    riding ? `Ride ${go}, walk ${back} back` : `Walk ${go}`,
    `${plural(option[KEY[need]], NOUN[need])} now`,
  ];
  if (option.chance != null && option.status === 'available') facts.push(`${odds(option.chance)} one is left`);
  if (option.status === 'unknown') facts.push('not reporting');
  if (option.status === 'closed') facts.push('closed');
  if ((option.status === 'empty' || option.status === 'full') && option.wait_min == null) facts.push('rarely any at this hour');
  return (
    <li className="bk-option">
      <i className={`bk-option__dot bk-tone--${option.verdict?.tone ?? 'unknown'}`} aria-hidden="true" />
      <button type="button" className="bk-option__body" onClick={() => onSelect(option.station_id)}>
        <b>{option.station}</b>
        <span>{facts.join(' · ')}</span>
      </button>
      <span className="bk-option__total" aria-label={totalMin(option) == null ? 'Time unknown' : `about ${mins(totalMin(option))} in all`}>{mins(totalMin(option))}</span>
    </li>
  );
}

// One line weighing the call against waiting here.
export function comparison(result) {
  const { station: here, best } = result;
  if (here.status === 'available' || !best) return null;
  if (totalMin(best) == null) return 'Rarely any here or nearby at this hour.';
  if (best.station_id === here.station_id) return 'Nothing nearby is faster.';
  const total = `About ${mins(best.expected_min)} in all`;
  if (here.status === 'unknown') return `${total}. This station is not reporting.`;
  if (here.status === 'closed') return `${total}. This station is closed.`;
  return totalMin(here) == null ? `${total}. Here, rarely any at this hour.` : `${total}, vs about ${mins(here.expected_min)} waiting here.`;
}

// Action-first station card. An empty, full, closed or silent station leads with waiting
// against moving; one that will likely run out before you get there leads with a better bet.
// `arrival` is this station and `nearBest` the best one, both as seen from where you start, or
// from where you are when `fromYou`.
export default function StationSheet({
  result, need, arrival = null, nearBest = null, fromYou = false, saved = {}, onSavePlace, onClose, onSelectStation, onStartHere, onPlan, onShowHours, onExplore,
  picks = null, onPicks = null,
}) {
  const here = result.station;
  const place = { name: here.station, lat: here.lat, lng: here.lng, station: here.station_id };
  const others = result.options.filter((o) => o.how !== 'here');
  const stuck = here.status !== 'available';
  const known = result.best && totalMin(result.best) != null;
  const moveWins = stuck && Boolean(known) && result.best.station_id !== here.station_id;
  const waitHere = stuck && Boolean(known) && !moveWins;
  const move = moveWins ? result.best : others.find((o) => totalMin(o) != null) ?? null;
  const risky = !stuck && arrival && nearBest && nearBest.station_id !== here.station_id
    && ['risky', 'skip'].includes(arrival.verdict?.tone);
  const better = !risky ? null : isSafer(nearBest, arrival) ? 'Safer'
    : isFaster(totalMin(nearBest), totalMin(arrival)) ? 'Faster' : null;
  const rest = stuck ? others.filter((o) => o.station_id !== move?.station_id) : others;
  const hours = useRef(null);
  const showHours = () => {
    onShowHours?.();
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    hours.current.focus({ preventScroll: true });
    hours.current.scrollIntoView?.({ behavior: still ? 'auto' : 'smooth', block: 'start' });
  };
  // Stuck, the other ways out come before the averages; else they are a footnote.
  const alternatives = rest.length > 0 && (
    <details className="bk-alts" open={stuck}>
      <summary>{stuck ? 'Other options' : 'Nearby alternatives'} ({rest.length})</summary>
      <ol className="bk-options">
        {rest.map((o) => <Option key={o.station_id} option={o} need={need} onSelect={onSelectStation} />)}
      </ol>
    </details>
  );
  const way = arrival && (arrival.walk_min >= 0.5 || (need === 'dock' && fromYou)) ? wayTo(arrival, need, fromYou) : null;
  const Icon = ICON[need];
  const slots = [['home', 'Home', Home], ['work', 'Work', Briefcase]];

  return (
    <div className="bk-sheet__station" role="region" aria-label={`At ${here.station}`}>
      <div className="bk-sheet__head">
        <div className="bk-sheet__title">
          <p className="bk-hero__kicker">
            <VerdictPill station={stuck ? here : arrival ?? here} waitHere={waitHere} />
            <b><Icon size={14} aria-hidden="true" />{stuck || better ? DOING[need] : HERE[need]}</b>
            {here.reported_s != null && here.status !== 'unknown' && <span>{reportedLabel(here.reported_s)}</span>}
          </p>
          <h2>{here.station}</h2>
        </div>
        <button type="button" className="bk-from__clear" onClick={onClose} aria-label="Close"><X size={18} aria-hidden="true" /></button>
      </div>
      {!stuck && arrival && (way || need === 'dock') && (
        <OddsPill p={arrival.chance}>{way ? `${way} · ${arrivalOdds(arrival, need).toLowerCase()}` : arrivalOdds(arrival, need)}</OddsPill>
      )}
      <StationWarnings station={here} />

      {stuck && (
        <DecisionCard heading={headline(result)} summary={comparison(result)} move={move} stay={here} need={need}
          moveWins={moveWins} onSelect={onSelectStation} />
      )}
      {better && (
        <DecisionCard arrival fromYou={fromYou} heading={`${better}: ${nearBest.station}`} move={nearBest} stay={arrival} need={need}
          moveWins onSelect={onSelectStation} />
      )}
      <Counts station={here} need={need} />
      <Conditions conditions={result.conditions} compact />

      <div className="bk-hero__actions">
        <a className={`bk-cta${moveWins || better ? ' bk-cta--quiet' : ''}`} aria-label={`Directions to ${here.station}`}
          href={mapsDirectionsUrl(place, { mode: need === 'dock' ? 'bicycling' : 'walking' })}
          target="_blank" rel="noopener noreferrer">
          <Navigation size={16} aria-hidden="true" /> Directions
        </a>
        <button type="button" className="bk-cta bk-cta--quiet" onClick={showHours}>
          <ChartColumn size={16} aria-hidden="true" /> Typical hours
        </button>
      </div>
      <div className="bk-action-row">
        <button type="button" className="bk-chip-btn" onClick={() => onPlan('to', place)}>
          <Route size={15} aria-hidden="true" /> Plan to
        </button>
        <button type="button" className="bk-chip-btn" onClick={() => onPlan('from', place)}>
          <ArrowUpRight size={15} aria-hidden="true" /> Plan from
        </button>
        <button type="button" className="bk-chip-btn" onClick={() => onStartHere(place)} title="Search nearby stations from here">
          <MapPin size={15} aria-hidden="true" /> Nearby
        </button>
      </div>
      {onSavePlace && (
        <div className="bk-pin-slots" role="group" aria-label="Save station as Home or Work">
          {slots.map(([slot, label, SlotIcon]) => {
            const isSaved = saved[slot]?.name === place.name;
            return (
              <button key={slot} type="button" className={`bk-slot-btn${isSaved ? ' is-saved' : ''}`} aria-pressed={isSaved}
                onClick={() => onSavePlace(slot, isSaved ? null : place)}>
                <SlotIcon size={13} aria-hidden="true" /> {isSaved ? `Saved as ${label}` : `Save as ${label}`}
              </button>
            );
          })}
        </div>
      )}

      {stuck && alternatives}
      <section ref={hours} className="bk-sheet__hours" tabIndex={-1} aria-label="Typical hours and weather">
        <StationHours station={here.station_id} need={need} picks={picks} onPicks={onPicks}
          onExplore={onExplore && (() => onExplore(place))} />
      </section>
      {!stuck && alternatives}
    </div>
  );
}
