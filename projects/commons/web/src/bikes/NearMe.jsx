import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Briefcase, ChevronDown, ChevronUp, Home } from 'lucide-react';
import BikeMap, { LEVELS } from './BikeMap.jsx';
import Conditions from './Conditions.jsx';
import Freshness from './Freshness.jsx';
import LocateButton from './LocateButton.jsx';
import ModeSwitch from './Mode.jsx';
import PlaceSearch from './PlaceSearch.jsx';
import StationSheet from './StationSheet.jsx';
import { TripBar, TripSheet } from './TripPlanner.jsx';
import { encodePlaceParam, mins, odds, reportedLabel, usePolling, useRecents, useSavedPlaces } from './live.js';
import { importMapLink } from './mapLink.js';

export { reportedLabel };

// Midtown, for a first look before you locate or search.
const MIDTOWN = { lat: 40.7505, lng: -73.9894 };
const wide = () => typeof window !== 'undefined' && window.matchMedia?.('(min-width: 760px)').matches;
const plural = (n, word) => `${word}${n === 1 ? '' : 's'}`;

// The data behind the verdict, in one line: walk, what is there now, and the odds.
export function dataLine(station, need, fromStation) {
  const classic = station.bikes - station.ebikes;
  const counts = need === 'dock'
    ? [`${station.open_docks} ${plural(station.open_docks, 'dock')}`, `${station.bikes} ${plural(station.bikes, 'bike')}`]
    : [`${classic} classic`, `${station.ebikes} ${plural(station.ebikes, 'e-bike')}`, `${station.open_docks} ${plural(station.open_docks, 'dock')}`];
  const parts = [fromStation && station.walk_min < 0.5 ? 'Here' : `${mins(station.walk_min)} walk`, counts.join(', ')];
  if (station.docks_disabled > 0) parts.push(`${station.docks_disabled} broken`);
  if (station.chance != null && station.status === 'available' && station.chance < 0.95) parts.push(`${odds(station.chance)} it lasts`);
  if (station.chance != null && (station.status === 'empty' || station.status === 'full') && station.chance >= 0.05) {
    parts.push(`${odds(station.chance)} it refills in time`);
  }
  return parts.join(' · ');
}

function StationRow({ station, need, best, fromStation, onSelect }) {
  const verdict = station.verdict ?? { tone: 'unknown', text: 'No live answer' };
  return (
    <li className={`bk-option bk-station${best ? ' is-best' : ''}`}>
      <i className={`bk-option__dot bk-verdict--${verdict.tone}`} aria-hidden="true" />
      <button type="button" className="bk-option__body" onClick={() => onSelect(station.station_id)}>
        <b>{best && <span className="bk-station__tag">Best · </span>}{station.station}</b>
        <span className={`bk-verdict--${verdict.tone}`}>{verdict.text}</span>
        <span>{dataLine(station, need, fromStation)}</span>
        {station.status === 'unknown' && station.reported_s != null && (
          <span className="bk-station__age is-stale">{reportedLabel(station.reported_s)}</span>
        )}
      </button>
      <span className="bk-option__total">{station.expected_min == null ? '—' : mins(station.expected_min)}</span>
    </li>
  );
}

function Legend({ need }) {
  const noun = need === 'dock' ? 'open docks' : need === 'ebike' ? 'e-bikes' : 'bikes';
  return (
    <ul className="bk-legend bk-legend--ramp" aria-label={`Map colors: ${noun}`}>
      {LEVELS.filter((l) => l.key !== 'unknown').map((l) => (
        <li key={l.key}><i style={{ background: l.color }} />{l.key === 'closed' ? l.label : `${l.label} ${noun}`}</li>
      ))}
    </ul>
  );
}

// Routes for the map: from a station to its options, or from where you are to the nearest stations.
function stationRoutes(result, need) {
  const here = result.station;
  return {
    from: here,
    to: result.options.map((o) => ({
      id: o.station_id, lat: o.lat, lng: o.lng, tone: o.verdict?.tone, ride: need === 'dock',
      best: o.station_id === result.best?.station_id,
      label: o.station_id !== here.station_id ? mins(o.expected_min)
        : o.status === 'available' ? 'Here' : `Wait ${mins(o.expected_min ?? o.wait_min)}`,
    })),
  };
}

function nearbyRoutes(result, origin) {
  return {
    from: origin,
    to: result.stations.map((s) => ({
      id: s.station_id, lat: s.lat, lng: s.lng, tone: s.verdict?.tone, best: s.station_id === result.best?.station_id,
      label: mins(s.expected_min ?? s.walk_min),
    })),
  };
}

// Unified mobile-first map: browse live docks, inspect stations, and plan door-to-door
// trips on one full-bleed map with a 3-state draggable bottom sheet.
export default function NearMe({
  origin, you, geo, watching = false, locate, onStartWatch, onOrigin, need, setNeed, live, focus,
  initialTrip = false, initialTripFrom = null, initialTripTo = null, initialEbike = false, initialImport = null,
}) {
  const [selected, setSelected] = useState(() => focus?.station ?? origin?.station ?? null);
  const [tripMode, setTripMode] = useState(initialTrip || Boolean(initialImport));
  const [tripFrom, setTripFrom] = useState(initialTripFrom);
  const [tripTo, setTripTo] = useState(initialTripTo);
  const [leave, setLeave] = useState(0);
  const [ebike, setEbike] = useState(() => initialEbike || need === 'ebike');
  const [altIndex, setAltIndex] = useState(0);
  const [snap, setSnap] = useState(() => (initialTrip || initialImport || focus?.station || origin ? 'half' : 'collapsed'));
  const [importState, setImportState] = useState({ status: 'idle', message: null });
  const [recents, addRecent] = useRecents();
  const [saved, savePlace] = useSavedPlaces();
  const drag = useRef(null);

  const effectiveFrom = tripFrom ?? you;
  const depart = leave ? new Date(Date.now() + leave * 60000).toISOString().slice(0, 16) + 'Z' : null;
  const planParams = tripMode && effectiveFrom && tripTo ? {
    from_lat: effectiveFrom.lat, from_lng: effectiveFrom.lng,
    to_lat: tripTo.lat, to_lng: tripTo.lng,
    ebike: ebike ? 'true' : null, depart,
  } : null;

  const wait = usePolling('wait', origin ? { lat: origin.lat, lng: origin.lng, need, limit: 5 } : null, Boolean(origin) && !tripMode);
  const options = usePolling('options', { station: selected, need }, Boolean(selected) && !tripMode);
  const plan = usePolling('plan', planParams, Boolean(planParams));

  const result = !tripMode && origin ? wait.data : null;
  const atStation = !tripMode && selected && options.data?.station?.station_id === selected ? options.data : null;
  const planResult = tripMode ? plan.data : null;
  const allTripOptions = useMemo(
    () => (planResult?.best ? [planResult.best, ...(planResult.alternatives ?? [])] : []),
    [planResult],
  );
  const safeAltIndex = altIndex < allTripOptions.length ? altIndex : 0;
  const activeTripOption = allTripOptions[safeAltIndex] ?? null;

  // Reset selected alternative when route endpoints change.
  useEffect(() => { setAltIndex(0); }, [effectiveFrom?.lat, effectiveFrom?.lng, tripTo?.lat, tripTo?.lng, ebike, leave]);

  // Keep shareable trip URL in sync when a trip is active.
  const shareUrl = useMemo(() => {
    if (!tripMode || !effectiveFrom || !tripTo || typeof window === 'undefined') return null;
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('tab', 'plan');
    const fromStr = encodePlaceParam(effectiveFrom);
    const toStr = encodePlaceParam(tripTo);
    if (fromStr) url.searchParams.set('from', fromStr);
    if (toStr) url.searchParams.set('to', toStr);
    if (ebike) url.searchParams.set('ebike', '1');
    return url.toString();
  }, [ebike, effectiveFrom, tripMode, tripTo]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    if (shareUrl) {
      const next = new URL(shareUrl);
      if (window.location.search !== next.search) window.history.replaceState({}, '', `${next.pathname}${next.search}`);
    } else if (!tripMode) {
      const cur = new URLSearchParams(window.location.search);
      if (cur.has('from') || cur.has('to') || cur.get('tab') === 'plan') {
        cur.delete('from');
        cur.delete('to');
        cur.delete('ebike');
        if (cur.get('tab') === 'plan') cur.delete('tab');
        const qs = cur.toString();
        window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
      }
    }
  }, [shareUrl, tripMode]);

  // Expand sheet to half when location finishes resolving in browse mode.
  const prevOrigin = useRef(origin);
  useEffect(() => {
    if (origin && !prevOrigin.current) setSnap('half');
    prevOrigin.current = origin;
  }, [origin]);

  const openTrip = useCallback((overrides = {}) => {
    setSelected(null);
    setTripMode(true);
    if ('from' in overrides) setTripFrom(overrides.from);
    else if (!tripFrom && origin) setTripFrom(origin);
    if ('to' in overrides) setTripTo(overrides.to);
    if (need === 'ebike') setEbike(true);
    setSnap('half');
  }, [need, origin, tripFrom]);

  const closeTrip = useCallback(() => {
    setTripMode(false);
    setImportState({ status: 'idle', message: null });
    setSnap(origin ? 'half' : 'collapsed');
  }, [origin]);

  const handleImportLink = useCallback(async (rawText, targetField = null) => {
    setImportState({ status: 'loading', message: 'Importing Maps link…' });
    setSelected(null);
    setTripMode(true);
    setSnap('half');
    try {
      const imported = await importMapLink(rawText);
      setImportState({ status: 'idle', message: null });
      if (imported.kind === 'route') {
        if (imported.from) {
          addRecent(imported.from);
          setTripFrom(imported.from);
        } else if (!tripFrom && origin) {
          setTripFrom(origin);
        }
        if (imported.to) {
          addRecent(imported.to);
          setTripTo(imported.to);
        }
      } else if (imported.destination) {
        addRecent(imported.destination);
        if (targetField === 'from') {
          setTripFrom(imported.destination);
        } else {
          if (!tripFrom && origin) setTripFrom(origin);
          setTripTo(imported.destination);
        }
      }
    } catch (error) {
      setImportState({ status: 'error', message: error.message || 'Could not import that Maps link.' });
    }
  }, [addRecent, origin, tripFrom]);

  // Run one-shot ?import= from PWA Share Target or iOS Share Sheet Shortcut.
  const importedOnMount = useRef(false);
  useEffect(() => {
    if (!initialImport || importedOnMount.current) return;
    importedOnMount.current = true;
    handleImportLink(initialImport);
  }, [initialImport, handleImportLink]);

  const pickPlace = (place) => {
    addRecent(place);
    onOrigin({ kind: place.station ? 'station' : 'place', name: place.name, lat: place.lat, lng: place.lng });
    setSelected(place.station ?? null);
    setSnap('half');
  };

  const planFromStation = (end, stationPlace) => {
    addRecent(stationPlace);
    if (end === 'from') {
      openTrip({ from: stationPlace, to: tripTo?.name === stationPlace.name ? null : tripTo });
    } else {
      openTrip({ from: tripFrom ?? origin ?? you, to: stationPlace });
    }
  };

  const watchDestinationDocks = (dest) => {
    setTripMode(false);
    setSelected(null);
    setNeed('dock');
    onOrigin({ kind: 'place', name: dest.name, lat: dest.lat, lng: dest.lng });
    if (you) onStartWatch?.();
    setSnap('half');
  };

  const handleSelectStation = (id) => {
    const stations = live.data?.stations;
    if (tripMode && stations) {
      const idx = stations.id.indexOf(id);
      if (idx >= 0) {
        const picked = { name: stations.name[idx], lat: stations.lat[idx], lng: stations.lng[idx], station: id };
        if (!effectiveFrom) { setTripFrom(picked); setSnap('half'); return; }
        if (!tripTo) { setTripTo(picked); setSnap('half'); return; }
        const altMatch = allTripOptions.findIndex((o) => o.start.station_id === id || o.end.station_id === id);
        if (altMatch >= 0) { setAltIndex(altMatch); setSnap('half'); return; }
      }
      setTripMode(false);
    }
    setSelected(id);
    setSnap('half');
  };

  const mapTrip = useMemo(() => {
    if (!tripMode || !activeTripOption || !effectiveFrom || !tripTo) return null;
    const altIds = [];
    for (const o of allTripOptions) {
      if (o.start.station_id !== activeTripOption.start.station_id) altIds.push(o.start.station_id);
      if (o.end.station_id !== activeTripOption.end.station_id) altIds.push(o.end.station_id);
    }
    return {
      origin: effectiveFrom,
      destination: tripTo,
      start: activeTripOption.start,
      end: activeTripOption.end,
      ride_min: activeTripOption.ride_min,
      ebike,
      altIds,
    };
  }, [activeTripOption, allTripOptions, ebike, effectiveFrom, tripMode, tripTo]);

  const routes = tripMode
    ? null
    : atStation ? stationRoutes(atStation, need)
      : result && !selected ? nearbyRoutes(result, origin) : null;

  const mapInsets = useMemo(() => {
    if (wide()) return { top: 16, left: 432 };
    const top = tripMode ? 156 : 108;
    const bottom = snap === 'collapsed' ? 0.14 : 0.42;
    return { top, bottom };
  }, [snap, tripMode]);

  const fit = useMemo(() => {
    if (mapTrip) {
      return {
        key: `trip:${effectiveFrom.lat},${effectiveFrom.lng}:${tripTo.lat},${tripTo.lng}:${safeAltIndex}:${ebike}`,
        points: [mapTrip.origin, mapTrip.start, mapTrip.end, mapTrip.destination],
      };
    }
    if (atStation) {
      return { key: `at:${selected}:${need}`, points: [atStation.station, ...atStation.options] };
    }
    if (result && !selected) {
      return { key: `near:${origin.lat},${origin.lng}:${need}`, points: [origin, ...result.stations] };
    }
    return null;
  }, [atStation, ebike, effectiveFrom, mapTrip, need, origin, result, safeAltIndex, selected, tripTo]);

  // Drag-to-snap on mobile bottom sheet handle.
  const onHandleDown = (event) => {
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { y0: event.clientY, moved: false };
  };
  const onHandleMove = (event) => {
    if (!drag.current) return;
    if (Math.abs(event.clientY - drag.current.y0) > 10) drag.current.moved = true;
  };
  const onHandleUp = (event) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const dy = event.clientY - d.y0;
    if (d.moved && Math.abs(dy) >= 28) {
      if (dy < 0) setSnap((s) => (s === 'collapsed' ? 'half' : 'full'));
      else setSnap((s) => (s === 'full' ? 'half' : 'collapsed'));
    } else {
      setSnap((s) => (s === 'collapsed' ? 'half' : s === 'half' ? 'full' : 'collapsed'));
    }
  };

  // Collapsed one-line summary so mobile users see ~80% live map while keeping live status visible.
  const collapsedSummary = useMemo(() => {
    if (tripMode) {
      if (activeTripOption) {
        return {
          title: `${mins(activeTripOption.expected_min)} by ${ebike ? 'e-bike' : 'bike'}`,
          sub: `${activeTripOption.start.station} → ${activeTripOption.end.station}`,
        };
      }
      return { title: 'Plan a trip', sub: !effectiveFrom ? 'Pick a starting point above' : 'Pick a destination above' };
    }
    if (atStation) {
      const h = atStation.station;
      return {
        title: h.station,
        sub: `${h.bikes} ${plural(h.bikes, 'bike')} · ${h.open_docks} ${plural(h.open_docks, 'dock')}`,
      };
    }
    if (result?.best) {
      const b = result.best;
      return {
        title: `Best: ${b.station}`,
        sub: `${mins(b.expected_min ?? b.walk_min)} · ${need === 'dock' ? `${b.open_docks} docks` : need === 'ebike' ? `${b.ebikes} e-bikes` : `${b.bikes} bikes`}`,
      };
    }
    return null;
  }, [activeTripOption, atStation, ebike, effectiveFrom, need, result, tripMode]);

  const sheetClass = `bk-sheet2 is-${snap}`;
  const sheetHeightVar = snap === 'collapsed' ? '92px' : snap === 'full' ? '78%' : '42%';

  return (
    <section className={`bk-mapview${tripMode ? ' is-trip' : ''}`} aria-label="Near me"
      style={{ '--bk-sheet-h': sheetHeightVar }}>
      {live.data ? (
        <BikeMap
          stations={live.data.stations}
          home={tripMode ? null : origin}
          you={you}
          center={MIDTOWN}
          focus={focus}
          need={need}
          highlight={!tripMode && result ? result.stations.map((s) => s.station_id) : []}
          selected={tripMode ? null : selected}
          routes={routes}
          trip={mapTrip}
          fit={fit}
          inset={mapInsets}
          geo={geo}
          watching={watching}
          onLocate={locate}
          onSelect={handleSelectStation}
          onClearSelect={() => setSelected(null)}
          onPanStart={() => { if (!wide() && snap !== 'collapsed') setSnap('collapsed'); }}
          onPin={(p) => { onOrigin({ kind: 'pin', name: 'Dropped pin', ...p }); setSelected(null); setTripMode(false); setSnap('half'); }}
          onPlanPin={(p) => openTrip({ from: tripFrom ?? origin ?? you, to: p })}
        />
      ) : (
        <p className="cc-caption bk-mapview__loading">{live.status === 'error' ? live.message : 'Loading stations…'}</p>
      )}

      <div className="bk-float">
        {tripMode ? (
          <TripBar
            from={effectiveFrom}
            to={tripTo}
            you={you}
            geo={geo}
            stations={live.data?.stations}
            recents={recents}
            saved={saved}
            leave={leave}
            ebike={ebike}
            onFrom={(p) => { if (p) addRecent(p); setTripFrom(p); }}
            onTo={(p) => { if (p) addRecent(p); setTripTo(p); if (p) setSnap('half'); }}
            onSwap={() => { setTripFrom(tripTo); setTripTo(effectiveFrom); }}
            onLocate={locate}
            onLeave={setLeave}
            onEbike={setEbike}
            onClose={closeTrip}
            onImportLink={handleImportLink}
          />
        ) : (
          <>
            <PlaceSearch
              stations={live.data?.stations}
              origin={origin}
              need={need}
              recents={recents}
              saved={saved}
              onPick={pickPlace}
              onPlanTo={(p) => { addRecent(p); openTrip({ from: origin ?? you, to: p }); }}
              onOpenPlan={() => openTrip()}
              onClear={origin && origin.kind !== 'you' ? () => { onOrigin(null); setSelected(null); } : null}
              onClearSaved={(slot) => savePlace(slot, null)}
              onImportLink={(raw) => handleImportLink(raw)}
            />
            <ModeSwitch need={need} setNeed={setNeed} />
          </>
        )}
      </div>

      <div className={sheetClass}>
        <button type="button" className="bk-sheet2__handle"
          onPointerDown={onHandleDown} onPointerMove={onHandleMove} onPointerUp={onHandleUp}
          onClick={(e) => { if (e.detail === 0) setSnap((s) => (s === 'collapsed' ? 'half' : s === 'half' ? 'full' : 'collapsed')); }}
          aria-label={snap === 'full' ? 'Lower the panel' : 'Raise the panel'}
          aria-expanded={snap !== 'collapsed'}>
          <span className="bk-sheet2__pill" aria-hidden="true" />
          <span className="sr-only">{snap === 'full' ? <ChevronDown size={16} /> : <ChevronUp size={16} />}</span>
        </button>

        {snap === 'collapsed' && (
          <div className="bk-sheet2__peek">
            {collapsedSummary ? (
              <button type="button" className="bk-sheet2__peek-btn" onClick={() => setSnap('half')}>
                <b>{collapsedSummary.title}</b>
                <span>{collapsedSummary.sub}</span>
              </button>
            ) : (
              <div className="bk-sheet2__peek-idle">
                <div className="bk-sheet2__peek-copy">
                  <b>Where are you starting?</b>
                  <span>{geo.status === 'locating' ? 'Finding you…' : 'Tap a dock, search, or locate yourself.'}</span>
                </div>
                <LocateButton geo={geo} locate={locate} label="Use my location" variant="primary" />
              </div>
            )}
            {geo.status === 'error' && <p className="cc-notice cc-notice--error" role="alert">{geo.message}</p>}
          </div>
        )}

        <div className={`bk-sheet2__content${snap === 'collapsed' ? ' is-hidden-mobile' : ''}`}>
          {importState.status === 'loading' && <p className="cc-caption" role="status">{importState.message}</p>}
          {importState.status === 'error' && <p className="cc-notice cc-notice--error" role="alert">{importState.message}</p>}
          {tripMode ? (
            <TripSheet
              from={effectiveFrom}
              to={tripTo}
              geo={geo}
              planState={plan}
              activeOption={activeTripOption}
              altIndex={safeAltIndex}
              ebike={ebike}
              shareUrl={shareUrl}
              onSelectAlt={setAltIndex}
              onInspectStation={(id) => { setTripMode(false); setSelected(id); setSnap('half'); }}
              onWatchDestinationDocks={watchDestinationDocks}
            />
          ) : selected ? (
            atStation ? (
              <StationSheet
                result={atStation}
                need={need}
                saved={saved}
                onSavePlace={savePlace}
                onClose={() => setSelected(null)}
                onSelectStation={(id) => { setSelected(id); setSnap('half'); }}
                onPlan={planFromStation}
                onStartHere={(place) => { onOrigin({ kind: 'station', ...place }); setSelected(null); }}
              />
            ) : options.status === 'error' ? (
              <p className="cc-notice cc-notice--error" role="alert">{options.message}</p>
            ) : <p className="cc-caption">Checking the station…</p>
          ) : !origin ? (
            <div className="bk-sheet2__intro">
              <p className="bk-verdict">Where are you starting?</p>
              <p className="bk-data">{geo.status === 'locating' ? 'Finding you…' : 'Locate yourself, search above, or tap a station on the map.'}</p>
              {geo.status === 'error' && <p className="cc-notice cc-notice--error" role="alert">{geo.message}</p>}
              <div className="bk-action-row">
                <LocateButton geo={geo} locate={locate} label="Use my location" variant="primary" />
                {saved.home && (
                  <button type="button" className="bk-chip-btn" onClick={() => pickPlace(saved.home)}>
                    <Home size={14} aria-hidden="true" /> Home
                  </button>
                )}
                {saved.work && (
                  <button type="button" className="bk-chip-btn" onClick={() => pickPlace(saved.work)}>
                    <Briefcase size={14} aria-hidden="true" /> Work
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              {wait.status === 'error' && !result && <p className="cc-notice cc-notice--error" role="alert">{wait.message}</p>}
              {!result && wait.status === 'loading' && <p className="cc-caption">Checking stations…</p>}
              {result && (
                <div className={`bk-results${wait.status === 'error' ? ' is-stale' : ''}`}>
                  <p className="bk-answer-line" aria-live="polite">{result.answer ?? result.message}</p>
                  <Conditions conditions={result.conditions} />
                  <ol className="bk-options">
                    {result.stations.map((s) => (
                      <StationRow key={s.station_id} station={s} need={need} fromStation={origin.kind === 'station'}
                        best={result.best?.station_id === s.station_id} onSelect={handleSelectStation} />
                    ))}
                  </ol>
                  <Freshness state={wait} />
                </div>
              )}
            </>
          )}
          <Legend need={need} />
          <p className="cc-caption bk-source">Odds use a year of Citi Bike trips. Map and places © OpenStreetMap contributors.</p>
        </div>
      </div>
    </section>
  );
}
