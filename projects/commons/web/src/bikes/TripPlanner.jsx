import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpDown, Briefcase, Check, Clock, Compass, ExternalLink, Home, Link2, LocateFixed, MapPin, Share2, SquareParking, X, Zap } from 'lucide-react';
import Conditions from './Conditions.jsx';
import Freshness from './Freshness.jsx';
import { mapsDirectionsUrl, mins, odds } from './live.js';
import { isMapLink } from './mapLink.js';
import { usePlaceResults } from './PlaceSearch.jsx';
import { ridingTips } from './tips.js';

export const LEAVE = [
  { label: 'Now', minutes: 0 },
  { label: '15m', minutes: 15 },
  { label: '30m', minutes: 30 },
  { label: '1h', minutes: 60 },
];

// Single compact field inside the floating From/To trip bar, with overlay autocomplete.
function TripField({
  id, label, placeholder, value, stations, near, you, geo, onLocate, recents, saved = {}, autoFocus, onPick, onImportLink,
}) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const wrap = useRef(null);
  const input = useRef(null);
  const linkDetected = Boolean(onImportLink && isMapLink(text));
  const results = usePlaceResults(linkDetected ? '' : text, stations, near);

  useEffect(() => {
    if (value) {
      setFocused(false);
    } else if (autoFocus) {
      setFocused(true);
      setTimeout(() => input.current?.focus(), 0);
    }
  }, [autoFocus, value]);

  useEffect(() => {
    if (!focused) return undefined;
    const onDown = (event) => {
      if (wrap.current && !wrap.current.contains(event.target)) setFocused(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [focused]);

  const choose = (place) => {
    onPick(place);
    setText('');
    setFocused(false);
  };

  const importText = (raw) => {
    onImportLink?.(raw, id);
    setText('');
    setFocused(false);
    input.current?.blur();
  };

  const savedEntries = [
    saved.home ? { slot: 'home', label: 'Home', Icon: Home, place: saved.home } : null,
    saved.work ? { slot: 'work', label: 'Work', Icon: Briefcase, place: saved.work } : null,
  ].filter(Boolean);
  const showMyLocation = focused && !text && (you || onLocate);
  const showSaved = focused && !text && savedEntries.length > 0;
  const showRecents = focused && !text && recents.length > 0;
  const showResults = focused && results.length > 0;
  const showDropdown = linkDetected || showMyLocation || showSaved || showRecents || showResults;

  return (
    <div className="bk-tripfield" ref={wrap}>
      <span className={`bk-tripfield__dot bk-tripfield__dot--${id}`} aria-hidden="true" />
      {!focused && value ? (
        <button type="button" className="bk-tripfield__picked" aria-label={`${label}: ${value.name}. Change`}
          onClick={() => { setFocused(true); setTimeout(() => input.current?.focus(), 0); }}>
          <span>{value.name}</span>
        </button>
      ) : (
        <input ref={input} id={`bk-trip-${id}`} className="bk-tripfield__input" type="search" autoComplete="off"
          aria-label={label} placeholder={placeholder} value={text}
          onFocus={() => setFocused(true)}
          onChange={(e) => { setText(e.target.value); setFocused(true); }}
          onPaste={(e) => {
            const pasted = e.clipboardData?.getData('text');
            if (onImportLink && isMapLink(pasted)) {
              e.preventDefault();
              importText(pasted);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setFocused(false); input.current?.blur(); }
            else if (e.key === 'Enter' && linkDetected) { e.preventDefault(); importText(text); }
          }} />
      )}
      {value && !focused && (
        <button type="button" className="bk-tripfield__clear" aria-label={`Clear ${label}`}
          onClick={() => { onPick(null); setText(''); setFocused(true); setTimeout(() => input.current?.focus(), 0); }}>
          <X size={15} aria-hidden="true" />
        </button>
      )}
      {showDropdown && (
        <div className="bk-dropdown bk-dropdown--trip" role="region" aria-label={`${label} suggestions`}>
          <ul className="bk-search__results">
            {linkDetected && (
              <li className="bk-search__item">
                <button type="button" className="bk-search__pick" onClick={() => importText(text)}>
                  <Link2 size={14} aria-hidden="true" />
                  <span className="bk-search__name">Import Google / Apple Maps link</span>
                </button>
              </li>
            )}
            {showMyLocation && (
              <li className="bk-search__item">
                <button type="button" className="bk-search__pick" onClick={() => {
                  if (you) choose({ kind: 'you', name: 'My location', lat: you.lat, lng: you.lng });
                  else { onLocate?.(); setFocused(false); }
                }}>
                  <LocateFixed size={14} aria-hidden="true" />
                  <span className="bk-search__name">{geo?.status === 'locating' ? 'Finding you…' : 'My location'}</span>
                </button>
              </li>
            )}
            {showSaved && savedEntries.map(({ slot, label: slotLabel, Icon, place }) => (
              <li key={slot} className="bk-search__item">
                <button type="button" className="bk-search__pick" onClick={() => choose(place)}>
                  <Icon size={14} aria-hidden="true" />
                  <span className="bk-search__name">{slotLabel}</span>
                  <small>{place.name}</small>
                </button>
              </li>
            ))}
            {(showResults ? results : showRecents ? recents : []).map((r) => (
              <li key={`${r.station ?? ''}${r.name}${r.lat}`} className="bk-search__item">
                <button type="button" className="bk-search__pick" onClick={() => choose(r)}>
                  {showResults ? <MapPin size={14} aria-hidden="true" /> : <Clock size={14} aria-hidden="true" />}
                  <span className="bk-search__name">{r.name}</span>
                  {r.detail && <small className={r.station ? 'is-station' : undefined}>{r.detail}</small>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// Floating top trip planner card over the live map.
export function TripBar({
  from, to, you, geo, stations, recents, saved = {}, leave, ebike,
  onFrom, onTo, onSwap, onLocate, onLeave, onEbike, onClose, onImportLink,
}) {
  return (
    <div className="bk-tripbar" role="region" aria-label="Plan a trip">
      <div className="bk-tripbar__card">
        <button type="button" className="bk-tripbar__btn bk-tripbar__back" onClick={onClose} aria-label="Close trip planner">
          <ArrowLeft size={18} aria-hidden="true" />
        </button>
        <div className="bk-tripbar__fields">
          <TripField id="from" label="From" placeholder="Starting point or Maps link" value={from}
            stations={stations} near={you} you={you} geo={geo} onLocate={onLocate} recents={recents} saved={saved}
            autoFocus={!from} onPick={onFrom} onImportLink={onImportLink} />
          <div className="bk-tripbar__divider" aria-hidden="true" />
          <TripField id="to" label="To" placeholder="Where to, or paste Maps link" value={to}
            stations={stations} near={from ?? you} you={you} geo={geo} onLocate={onLocate} recents={recents} saved={saved}
            autoFocus={Boolean(from && !to)} onPick={onTo} onImportLink={onImportLink} />
        </div>
        <button type="button" className="bk-tripbar__btn bk-tripbar__swap" onClick={onSwap} aria-label="Swap start and destination">
          <ArrowUpDown size={17} aria-hidden="true" />
        </button>
      </div>

      <div className="bk-tripbar__opts">
        <div className="bk-pill-group" role="tablist" aria-label="Leave">
          {LEAVE.map((l) => (
            <button key={l.label} type="button" role="tab" className="bk-pill-opt"
              aria-selected={leave === l.minutes} onClick={() => onLeave(l.minutes)}>{l.label}</button>
          ))}
        </div>
        <button type="button" role="switch" aria-checked={ebike}
          className={`bk-pill-opt bk-pill-opt--ebike${ebike ? ' is-on' : ''}`}
          onClick={() => onEbike(!ebike)}>
          <Zap size={14} aria-hidden="true" /> E-bike
        </button>
      </div>
    </div>
  );
}

function TripLeg({ kind, station, noun, onInspect, action }) {
  const count = noun === 'dock' ? station.open_docks : noun === 'ebike' ? station.ebikes : station.bikes;
  const what = noun === 'dock' ? 'docks' : noun === 'ebike' ? 'e-bikes' : 'bikes';
  return (
    <li className={`bk-step bk-step--${kind}`}>
      <div className="bk-step__row">
        <button type="button" className="bk-step__btn" onClick={() => onInspect?.(station.station_id)}>
          <b>{station.station}</b>
          <span>{count} {what} now{station.chance != null ? ` · odds on arrival ${odds(station.chance)}` : ''}</span>
        </button>
        {action}
      </div>
    </li>
  );
}

// Bottom-sheet trip result with selectable dock pairs, Maps directions, share link, and "Watch destination docks".
export function TripSheet({
  from, to, geo, planState, activeOption, altIndex, ebike, shareUrl,
  onSelectAlt, onInspectStation, onWatchDestinationDocks,
}) {
  const [copied, setCopied] = useState(false);
  const result = planState.data;
  const allOptions = result?.best ? [result.best, ...(result.alternatives ?? [])] : [];

  const shareTrip = async () => {
    if (!shareUrl) return;
    if (navigator.share) {
      try { await navigator.share({ title: `Citi Bike: ${from.name} → ${to.name}`, url: shareUrl }); return; } catch { /* fall back to clipboard */ }
    }
    try {
      await navigator.clipboard?.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* clipboard unavailable */ }
  };

  if (!from || !to) {
    return (
      <div className="bk-trip-empty">
        <p className="bk-verdict">{!from ? 'Pick a starting point' : 'Where are you headed?'}</p>
        <p className="bk-data">
          {!from
            ? 'Type an address above, tap My location, tap any dock, or paste a Google/Apple Maps link.'
            : 'Type a destination above, tap a dock, or paste a Google/Apple Maps link to see pickup and dropoff docks.'}
        </p>
        {geo?.status === 'error' && <p className="cc-notice cc-notice--error" role="alert">{geo.message}</p>}
      </div>
    );
  }

  if (planState.status === 'error' && !result) {
    return <p className="cc-notice cc-notice--error" role="alert">{planState.message}</p>;
  }
  if (!result) {
    return <p className="cc-caption">Finding the fastest pickup & dropoff docks…</p>;
  }
  if (!activeOption) {
    return <p className="cc-body">{result.answer ?? result.message}</p>;
  }

  const walkFaster = result.walk_only_min <= activeOption.expected_min;
  const tips = ridingTips(activeOption.start, activeOption.end);

  return (
    <div className={`bk-results bk-trip-sheet${planState.status === 'error' ? ' is-stale' : ''}`} aria-live="polite">
      <div className="bk-trip-sheet__head">
        <div className="bk-trip-sheet__summary">
          <p className="bk-plan__total">
            <b>{mins(activeOption.expected_min)}</b> by {ebike ? 'e-bike' : 'bike'}
            <span> · {mins(result.walk_only_min)} walk</span>
          </p>
          {walkFaster && <span className="bk-pill bk-pill--walk">Walking is faster</span>}
        </div>
        {shareUrl && (
          <button type="button" className="bk-trip-share" onClick={shareTrip} aria-label="Share trip link">
            {copied ? <Check size={15} aria-hidden="true" /> : <Share2 size={15} aria-hidden="true" />}
            <span>{copied ? 'Copied' : 'Share'}</span>
          </button>
        )}
      </div>

      <Conditions conditions={result.conditions} compact />

      <ol className="bk-steps">
        <li className="bk-step bk-step--walk">Walk {mins(activeOption.start.walk_min)}</li>
        <TripLeg kind="start" station={activeOption.start} noun={ebike ? 'ebike' : 'bike'} onInspect={onInspectStation}
          action={(
            <a className="bk-step__action" href={mapsDirectionsUrl(activeOption.start, { from, mode: 'walking' })}
              target="_blank" rel="noopener noreferrer" aria-label={`Directions to ${activeOption.start.station}`}>
              <ExternalLink size={13} aria-hidden="true" /> Maps
            </a>
          )} />
        <li className="bk-step bk-step--ride">Ride {mins(activeOption.ride_min)}</li>
        <TripLeg kind="end" station={activeOption.end} noun="dock" onInspect={onInspectStation}
          action={(
            <button type="button" className="bk-step__action bk-step__action--dock" onClick={() => onWatchDestinationDocks(to)}>
              <SquareParking size={13} aria-hidden="true" /> Nearby docks
            </button>
          )} />
        <li className="bk-step bk-step--walk">Walk {mins(activeOption.end.walk_min)}</li>
      </ol>

      {tips.length > 0 && (
        <ul className="bk-tips" aria-label="Riding tips">
          {tips.map((tip) => (
            <li key={tip}><Compass size={15} aria-hidden="true" /><span>{tip}</span></li>
          ))}
        </ul>
      )}

      {!result.live && <p className="cc-caption">More than an hour out: timing only, no live odds.</p>}

      {allOptions.length > 1 && (
        <div className="bk-trip-alts">
          <p className="bk-sheet__kicker">Dock pairs</p>
          <ol className="bk-options">
            {allOptions.map((o, idx) => (
              <li key={`${o.start.station_id}-${o.end.station_id}`} className={`bk-option${idx === altIndex ? ' is-best' : ''}`}>
                <i className={`bk-option__dot bk-verdict--${idx === 0 ? 'go' : 'likely'}`} aria-hidden="true" />
                <button type="button" className="bk-option__body" onClick={() => onSelectAlt(idx)}>
                  <b>{idx === 0 ? 'Best · ' : ''}{o.start.station} → {o.end.station}</b>
                  <span>{o.start[ebike ? 'ebikes' : 'bikes']} {ebike ? 'e-bikes' : 'bikes'} · {o.end.open_docks} docks</span>
                </button>
                <span className="bk-option__total">{mins(o.expected_min)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {result.live && <Freshness state={planState} />}
    </div>
  );
}
