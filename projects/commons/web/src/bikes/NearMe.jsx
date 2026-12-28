import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import BikeMap, { COUNTED, LEVELS } from './BikeMap.jsx';
import Conditions, { WeatherChip } from './Conditions.jsx';
import Freshness from './Freshness.jsx';
import HeroPick, { OtherBike } from './HeroPick.jsx';
import LocateButton from './LocateButton.jsx';
import ModeSwitch, { likesEbike } from './Mode.jsx';
import PlaceSearch from './PlaceSearch.jsx';
import QuickTrips from './QuickTrips.jsx';
import { arrivalOdds, classicCue, toneOf, VerdictPill } from './StationParts.jsx';
import StationHours from './StationHours.jsx';
import StationSheet from './StationSheet.jsx';
import { TripBar, TripSheet } from './TripPlanner.jsx';
import { encodePlaceParam, mins, reach, rememberedSpot, rememberSpot, reportedLabel, spotKey, totalMin, usePolling, useRecents, useSavedPlaces, wayTo } from './live.js';
import { importMapLink } from './mapLink.js';

export { reportedLabel };

// Midtown, for a first look before you locate or search.
const MIDTOWN = { lat: 40.7505, lng: -73.9894 };
const wide = () => typeof window !== 'undefined' && window.matchMedia?.('(min-width: 760px)').matches;
// A short phone gets a taller half sheet, so the weather under the best pick clears the fold (bikes.css, --bk-half).
const halfSheet = () => (window.matchMedia?.('(max-height: 780px)').matches ? 0.5 : 0.46);
const plural = (n, word) => `${word}${n === 1 ? '' : 's'}`;

// The data behind the verdict, in one line: how far, what is there now, and the odds.
export function dataLine(station, need, fromStation, fromYou) {
  const classic = station.bikes - station.ebikes;
  const counts = need === 'dock'
    ? [`${station.open_docks} open ${plural(station.open_docks, 'dock')}`, `${station.bikes} ${plural(station.bikes, 'bike')}`]
    : [`${classic} classic`, `${station.ebikes} ${plural(station.ebikes, 'e-bike')}`, `${station.open_docks} ${plural(station.open_docks, 'dock')}`];
  const parts = [fromStation && station.walk_min < 0.5 ? 'Here' : wayTo(station, need, fromYou), counts.join(', ')];
  if (station.docks_disabled > 0) parts.push(`${station.docks_disabled} broken`);
  const gone = station.status === 'empty' || station.status === 'full';
  if (station.chance != null && (gone ? station.chance >= 0.05 : station.status === 'available' && station.chance < 0.95)) {
    parts.push(arrivalOdds(station, need).toLowerCase());
  }
  return parts.join(' · ');
}

function StationRow({ station, need, fromStation, fromYou, onSelect }) {
  const verdict = station.verdict ?? { tone: 'unknown', text: 'No live answer' };
  return (
    <li className="bk-option bk-station">
      <i className={`bk-option__dot bk-tone--${verdict.tone}`} aria-hidden="true" />
      <button type="button" className="bk-option__body" onClick={() => onSelect(station.station_id)}>
        <b>{station.station}</b>
        <span className={`bk-station__verdict bk-tone--${verdict.tone}`}>{verdict.text}</span>
        <span>{dataLine(station, need, fromStation, fromYou)}</span>
        {station.status === 'unknown' && station.reported_s != null && (
          <span className="bk-station__age is-stale">{reportedLabel(station.reported_s)}</span>
        )}
      </button>
      <span className="bk-option__total">{reach(station, need, fromYou)}</span>
    </li>
  );
}

// The answer read aloud. The API's own words are for walkers, so while parking it is said here.
function spokenAnswer(result, need, fromYou) {
  const { best } = result;
  if (need !== 'dock' || !best) return result.answer ?? result.message;
  return `Best to park: ${best.station}, ${wayTo(best, need, fromYou)}, ${best.open_docks} open ${plural(best.open_docks, 'dock')} now.`;
}

// Why the best pick is not simply the nearest station; the API's answer ends with it.
export function nearestReason(result) {
  const text = result.answer ?? result.message ?? '';
  const at = text.indexOf(' The nearest, ');
  return at < 0 ? null : text.slice(at + 1);
}

const PEEK = { bike: 'Bike at', ebike: 'E-bike at', dock: 'Park at' };
const OTHERS = { bike: 'Other bikes nearby', ebike: 'Other e-bikes nearby', dock: 'Other docks nearby' };

function levelWords({ key, label }, need) {
  if (key === 'closed' || key === 'unknown') return label;
  return key === 'out' && need === 'dock' ? 'Full' : `${label} ${COUNTED[need]}`;
}

function Legend({ need }) {
  return (
    <ul className="bk-legend bk-legend--ramp" aria-label={`Map colors: ${COUNTED[need]}`}>
      {LEVELS.map((l) => (
        <li key={l.key}>
          {l.key === 'unknown' ? <i className="is-hollow" /> : <i style={{ background: l.color, boxShadow: l.edge && `inset 0 0 0 1px ${l.edge}` }} />}
          {levelWords(l, need)}
        </li>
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
      label: o.station_id !== here.station_id ? mins(totalMin(o))
        : o.status === 'available' ? 'Here' : totalMin(o) == null ? 'Unknown wait' : `Wait ${mins(totalMin(o))}`,
    })),
  };
}

function nearbyRoutes(result, origin, need) {
  return {
    from: origin,
    to: result.stations.map((s) => ({
      id: s.station_id, lat: s.lat, lng: s.lng, tone: s.verdict?.tone, best: s.station_id === result.best?.station_id,
      label: reach(s, need, origin.kind === 'you'),
    })),
  };
}

// Unified mobile-first map: browse live docks, inspect stations, and plan door-to-door
// trips on one full-bleed map with a 3-state draggable bottom sheet.
export default function NearMe({
  origin, you, geo, watching = false, locate, onStartWatch, onOrigin, need, setNeed, live, focus, active = true, onExplore,
  initialTrip = false, initialTripFrom = null, initialTripTo = null, initialEbike = false, initialImport = null,
}) {
  const [selected, setSelected] = useState(() => focus?.station ?? origin?.station ?? null);
  const [tripMode, setTripMode] = useState(initialTrip || Boolean(initialImport));
  const [tripFrom, setTripFrom] = useState(initialTripFrom);
  const [tripTo, setTripTo] = useState(initialTripTo);
  const [leave, setLeave] = useState(0);
  const [ebike, setEbike] = useState(() => initialEbike || need === 'ebike' || (need === 'dock' && likesEbike()));
  const [altIndex, setAltIndex] = useState(0);
  const [snap, setSnap] = useState(() => (initialTrip || initialImport || focus?.station || origin ? 'half' : 'collapsed'));
  // Counts taps on the collapsed sheet's weather: each opens the forecast in the raised one.
  const [forecastTaps, setForecastTaps] = useState(0);
  const [importState, setImportState] = useState({ status: 'idle', message: null });
  const [recents, addRecent] = useRecents();
  const [saved, savePlace] = useSavedPlaces();
  const [initialCenter] = useState(() => rememberedSpot(saved.home));
  // 'home' or 'work' while the next place picked is to be saved there.
  const [pinning, setPinning] = useState(null);
  // The day, hour and weather chosen for the open station's typical hours: they outlast a mode switch, not the station.
  const [hoursView, setHoursView] = useState({ station: null, picks: {} });
  const hoursPicks = hoursView.station === selected ? hoursView.picks : {};
  const pickHours = (change) => setHoursView((v) => ({ station: selected, picks: { ...(v.station === selected ? v.picks : {}), ...change } }));
  // The end of a trip being looked at, with the odds the trip gave for when you get there. It lasts
  // for that one look: closing the station, or any change of station, mode or spot, ends it for good.
  const [leg, setLeg] = useState(null);
  const spot = spotKey(origin);
  if (leg && (tripMode || leg.station !== selected || leg.need !== need || leg.spot !== spot)) setLeg(null);
  // Whether the map is showing counts that need a key.
  const [counts, setCounts] = useState(false);
  const drag = useRef(null);
  // The map's E-bike switch and a trip's are one choice, but only the map's is remembered. Parking
  // leaves it alone, so Get a bike goes back to the kind you had.
  const chooseNeed = (next, options) => {
    setPinning(null);
    setNeed(next, options);
    if (next !== 'dock') setEbike(next === 'ebike');
  };
  // A trip shared with e-bikes on stays on e-bikes when it closes.
  const matchTrip = () => { if (ebike && need === 'bike') setNeed('ebike', { persist: false }); };
  // Opened from Park, a trip closes back onto Park whichever bike it was for.
  const chooseEbike = (next) => {
    setEbike(next);
    if (need !== 'dock') setNeed(next ? 'ebike' : 'bike', { persist: false });
  };
  const cancelPinning = useCallback(() => setPinning(null), []);

  // You are where a trip starts, unless you are where it ends; keep a live "you" origin tracking GPS.
  const effectiveFrom = tripFrom?.kind === 'you' ? (you ?? tripFrom) : (tripFrom ?? (tripTo?.kind === 'you' ? null : you));
  const fromKey = spotKey(effectiveFrom), toKey = spotKey(tripTo);
  const depart = leave ? new Date(Date.now() + leave * 60000).toISOString().slice(0, 16) + 'Z' : null;
  const planParams = tripMode && effectiveFrom && tripTo ? {
    from_lat: effectiveFrom.lat, from_lng: effectiveFrom.lng,
    to_lat: tripTo.lat, to_lng: tripTo.lng,
    ebike: ebike ? 'true' : null, depart,
  } : null;

  const browsing = active && !tripMode;
  const near = (kind) => (origin ? { lat: origin.lat, lng: origin.lng, need: kind, limit: 5 } : null);
  // `include` answers for the open station from where you start, however far it is. It adds to
  // the answer for this spot and mode without changing the rest.
  const wait = usePolling('wait', origin ? { ...near(need), include: selected } : null, Boolean(origin) && browsing,
    { from: spotKey(origin), need });
  const otherNeed = need === 'bike' ? 'ebike' : need === 'ebike' ? 'bike' : null;
  const other = usePolling('wait', near(otherNeed), Boolean(origin && otherNeed) && browsing && !selected,
    { from: spotKey(origin), need: otherNeed });
  const options = usePolling('options', { station: selected, need }, Boolean(selected) && browsing);
  // `depart` moves with the clock; "in 30 minutes" stays the same question.
  const plan = usePolling('plan', planParams, active && Boolean(planParams),
    planParams && { from: fromKey, to: toKey, ebike, leave });

  const result = !tripMode && origin ? wait.data : null;
  const atStation = !tripMode && selected && options.data?.station?.station_id === selected ? options.data : null;
  const selectedName = selected ? live.data?.stations.name[live.data.stations.id.indexOf(selected)] : null;
  const fromYou = origin?.kind === 'you';
  // The live feed's weather, until an answer brings its own.
  const liveWeather = live.data?.weather ? { weather: live.data.weather } : null;
  const arrival = leg ? leg.arrival : !result || !selected ? null
    : [result.selected, ...result.stations].find((s) => s?.station_id === selected) ?? null;
  const planResult = tripMode ? plan.data : null;
  const allTripOptions = useMemo(
    () => (planResult?.best ? [planResult.best, ...(planResult.alternatives ?? [])] : []),
    [planResult],
  );
  const safeAltIndex = altIndex < allTripOptions.length ? altIndex : 0;
  const activeTripOption = allTripOptions[safeAltIndex] ?? null;

  // Reset selected alternative when route endpoints change.
  useEffect(() => { setAltIndex(0); }, [fromKey, toKey, ebike, leave]);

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
    setPinning(null);
    setTripMode(true);
    if ('from' in overrides) setTripFrom(overrides.from);
    else if (!tripFrom && origin) setTripFrom(origin);
    if ('to' in overrides) setTripTo(overrides.to);
    if (need === 'ebike') setEbike(true);
    setSnap('half');
  }, [need, origin, tripFrom]);

  // One tap to a trip home or to work, from the place on screen or from wherever you are.
  const quickTrip = (place) => {
    if (!origin) locate();
    openTrip({ from: tripMode ? tripFrom : origin, to: place });
  };

  const savePin = (place) => {
    savePlace(pinning, place);
    setPinning(null);
  };

  const closeTrip = () => {
    setTripMode(false);
    setImportState({ status: 'idle', message: null });
    matchTrip();
    setSnap(origin ? 'half' : 'collapsed');
  };

  const handleImportLink = useCallback(async (rawText, targetField = null, askLocation = true) => {
    setPinning(null);
    setImportState({ status: 'loading', message: 'Importing Maps link…' });
    if (askLocation && !origin && !tripFrom) locate();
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
  }, [addRecent, locate, origin, tripFrom]);

  // Run one-shot ?import= from PWA Share Target or iOS Share Sheet Shortcut.
  const importedOnMount = useRef(false);
  useEffect(() => {
    if (!initialImport || importedOnMount.current) return;
    importedOnMount.current = true;
    // A shared link opens the page without a tap, so it never asks for your location by itself.
    handleImportLink(initialImport, null, false);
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
    setNeed('dock', { persist: false });
    onOrigin({ kind: 'place', name: dest.name, lat: dest.lat, lng: dest.lng });
    if (you) onStartWatch?.();
    setSnap('half');
  };

  // From a list or a card: look at that station. Never a choice of Home or Work.
  const openStation = (id) => {
    setPinning(null);
    setLeg(null);
    setSelected(id);
    setSnap('half');
  };

  // From a trip: a pickup is a place to get a bike and a dropoff one to park, whatever the map was
  // on before. For this visit only, like the rest of a trip.
  const inspectLeg = (station, kind) => {
    setTripMode(false);
    setNeed(kind, { persist: false });
    openStation(station.station_id);
    setLeg({ need: kind, station: station.station_id, spot,
      arrival: station.chance == null ? null : { ...station, status: 'available', verdict: { tone: toneOf(station.chance) } } });
  };

  const handleMapSelect = (id) => {
    const stations = live.data?.stations;
    const idx = stations?.id.indexOf(id);
    if (idx >= 0) {
      const picked = { name: stations.name[idx], lat: stations.lat[idx], lng: stations.lng[idx], station: id };
      rememberSpot(picked);
      if (pinning) {
        savePin(picked);
        return;
      }
      if (tripMode) {
        if (!effectiveFrom) { setTripFrom(picked); setSnap('half'); return; }
        if (!tripTo) { setTripTo(picked); setSnap('half'); return; }
        const altMatch = allTripOptions.findIndex((o) => o.start.station_id === id || o.end.station_id === id);
        if (altMatch >= 0) { setAltIndex(altMatch); setSnap('half'); return; }
      }
    }
    if (tripMode) {
      setTripMode(false);
      matchTrip();
    }
    openStation(id);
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
      : result && !selected ? nearbyRoutes(result, origin, need) : null;

  const mapInsets = useMemo(() => {
    if (wide()) return { top: 16, left: 432 };
    const top = tripMode ? 164 : 170;
    const bottom = snap === 'collapsed' ? 0.16 : halfSheet();
    return { top, bottom };
  }, [snap, tripMode]);

  const fit = useMemo(() => {
    if (mapTrip) {
      return {
        key: `trip:${fromKey}:${toKey}:${safeAltIndex}:${ebike}`,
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
  }, [atStation, ebike, fromKey, mapTrip, need, origin, result, safeAltIndex, selected, toKey]);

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
      return {
        title: 'Plan a trip',
        sub: !effectiveFrom ? 'Pick a starting point above' : !tripTo ? 'Pick a destination above'
          : planResult ? planResult.answer ?? planResult.message : plan.status === 'error' ? plan.message : 'Finding route…',
      };
    }
    if (atStation) {
      const h = atStation.station;
      const bikes = `${h.bikes} ${plural(h.bikes, 'bike')}`, docks = `${h.open_docks} open ${plural(h.open_docks, 'dock')}`;
      return {
        station: h.status === 'available' ? arrival ?? h : h,
        waitHere: atStation.best?.station_id === h.station_id,
        title: h.station,
        sub: need === 'dock' ? `${docks} · ${bikes}` : `${need === 'ebike' ? `${h.ebikes} ${plural(h.ebikes, 'e-bike')}` : bikes} · ${docks}`,
      };
    }
    if (result?.best) {
      const b = result.best;
      const shown = result.need ?? need;
      const count = shown === 'dock' ? b.open_docks : shown === 'ebike' ? b.ebikes : b.bikes;
      return {
        station: b,
        waitHere: true,
        title: `${PEEK[shown]}: ${b.station}`,
        time: reach(b, shown, fromYou).replace('Wait ', ''),
        sub: [`${count} ${plural(count, shown === 'dock' ? 'open dock' : shown === 'ebike' ? 'e-bike' : 'bike')}`,
          shown === 'dock' && !fromYou && wayTo(b, shown, fromYou), classicCue(b, shown)?.toLowerCase(),
          arrivalOdds(b, shown).toLowerCase()].filter(Boolean).join(' · '),
      };
    }
    return null;
  }, [activeTripOption, arrival, atStation, ebike, effectiveFrom, fromYou, need, plan.message, plan.status, planResult, result, tripMode, tripTo]);

  const sheetClass = `bk-sheet2 is-${snap}`;
  const peekHeight = geo.status === 'error' ? 184 : 104;
  const sheetHeightVar = snap === 'collapsed' ? `calc(${peekHeight}px + env(safe-area-inset-bottom))`
    : snap === 'full' ? '78%' : 'var(--bk-half)';

  return (
    <section className={`bk-mapview${tripMode ? ' is-trip' : ''}`} aria-label="Near me" hidden={!active}
      data-mode={tripMode ? (ebike ? 'ebike' : 'bike') : need}
      style={{ '--bk-sheet-h': sheetHeightVar }}>
      {live.data ? (
        <BikeMap
          stations={live.data.stations}
          home={tripMode ? null : origin}
          you={you}
          center={initialCenter ?? MIDTOWN}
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
          onSelect={handleMapSelect}
          onClearSelect={() => setSelected(null)}
          onPanStart={() => { if (!wide() && snap !== 'collapsed') setSnap('collapsed'); }}
          onPin={(p) => { setPinning(null); onOrigin({ kind: 'pin', name: 'Dropped pin', ...p }); setSelected(null); setTripMode(false); setSnap('half'); }}
          onCounts={setCounts}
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
            onEbike={chooseEbike}
            onClose={closeTrip}
            onImportLink={handleImportLink}
          />
        ) : (
          <>
            <PlaceSearch
              stations={live.data?.stations}
              origin={origin}
              near={origin ?? initialCenter}
              need={need}
              recents={recents}
              saved={saved}
              onPick={pickPlace}
              onPlanTo={(p) => { addRecent(p); openTrip({ from: origin ?? you, to: p }); }}
              onOpenPlan={() => openTrip()}
              onClear={origin && origin.kind !== 'you' ? () => { onOrigin(null); setSelected(null); } : null}
              onClearSaved={(slot) => savePlace(slot, null)}
              onImportLink={(raw) => handleImportLink(raw)}
              pinning={pinning}
              you={you}
              onPinSlot={setPinning}
              onPinPick={savePin}
              onPinCancel={cancelPinning}
            />
            <ModeSwitch need={need} setNeed={chooseNeed} ebike={ebike} />
            <div className="bk-strip">
              <QuickTrips saved={saved} from={origin} onGo={quickTrip} onSet={setPinning} />
              {counts && <p className="bk-key"><span>Numbers:</span> <b>{COUNTED[need]}</b></p>}
            </div>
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
                <span className="bk-sheet2__peek-top">
                  {collapsedSummary.station && <VerdictPill station={collapsedSummary.station} waitHere={collapsedSummary.waitHere} />}
                  <b>{collapsedSummary.title}</b>
                  {collapsedSummary.time && <strong>{collapsedSummary.time}</strong>}
                </span>
                <span>{collapsedSummary.sub}</span>
              </button>
            ) : (
              <div className="bk-sheet2__peek-idle">
                <div className="bk-sheet2__peek-copy">
                  <b>{need === 'dock' ? 'Where are you parking?' : 'Where are you starting?'}</b>
                  {(geo.status === 'locating' || !liveWeather) && <span>{geo.status === 'locating' ? 'Finding you…' : 'Tap a dock, search, or locate yourself.'}</span>}
                  <WeatherChip weather={liveWeather?.weather} onOpen={() => { setForecastTaps((n) => n + 1); setSnap('half'); }} />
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
              quickTrips={(saved.home || saved.work) && <QuickTrips saved={saved} from={effectiveFrom} onGo={quickTrip} />}
              onSelectAlt={setAltIndex}
              onInspectStation={inspectLeg}
              onWatchDestinationDocks={watchDestinationDocks}
            />
          ) : selected ? (
            atStation ? (
              <StationSheet
                result={atStation}
                need={atStation.need ?? need}
                arrival={arrival}
                nearBest={leg ? null : result?.best ?? null}
                fromYou={fromYou && !leg}
                onShowHours={() => setSnap('full')}
                onExplore={onExplore}
                picks={hoursPicks}
                onPicks={pickHours}
                saved={saved}
                onSavePlace={savePlace}
                onClose={() => setSelected(null)}
                onSelectStation={openStation}
                onPlan={planFromStation}
                onStartHere={(place) => { onOrigin({ kind: 'station', ...place }); setSelected(null); }}
              />
            ) : options.status === 'error' ? (
              <div className="bk-sheet__station" role="region" aria-label={selectedName ? `At ${selectedName}` : 'Station'}>
                <div className="bk-sheet__head">
                  <div className="bk-sheet__title"><h2>{selectedName ?? 'This station'}</h2></div>
                  <button type="button" className="bk-from__clear" onClick={() => setSelected(null)} aria-label="Close"><X size={18} aria-hidden="true" /></button>
                </div>
                <p className="cc-notice cc-notice--error" role="alert">{options.message}</p>
                {/* The averages need no live docks. */}
                <section className="bk-sheet__hours" aria-label="Typical hours and weather">
                  <StationHours station={selected} need={need} picks={hoursPicks} onPicks={pickHours} />
                </section>
              </div>
            ) : <p className="cc-caption">Checking the station…</p>
          ) : !origin ? (
            <div className="bk-sheet2__intro">
              <p className="bk-verdict">{need === 'dock' ? 'Where are you parking?' : 'Where are you starting?'}</p>
              <p className="bk-data">{geo.status === 'locating' ? 'Finding you…' : 'Locate yourself, search above, or tap a station on the map.'}</p>
              {geo.status === 'error' && <p className="cc-notice cc-notice--error" role="alert">{geo.message}</p>}
              <div className="bk-action-row">
                <LocateButton geo={geo} locate={locate} label="Use my location" variant="primary" />
              </div>
              <Conditions key={forecastTaps} conditions={liveWeather} startOpen={forecastTaps > 0} />
            </div>
          ) : (
            <>
              {wait.status === 'error' && !result && <p className="cc-notice cc-notice--error" role="alert">{wait.message}</p>}
              {!result && wait.status === 'loading' && <p className="cc-caption">Checking stations…</p>}
              {!result && <Conditions conditions={liveWeather} />}
              {result && (
                <div className={`bk-results${wait.status === 'error' ? ' is-stale' : ''}`}>
                  <p className="sr-only" aria-live="polite">{spokenAnswer(result, result.need ?? need, fromYou)}</p>
                  {result.best ? (
                    <HeroPick station={result.best} need={result.need ?? need} why={nearestReason(result)} fromYou={fromYou}
                      here={origin.kind === 'station' && result.best.walk_min < 0.5} onInspect={openStation} />
                  ) : <p className="bk-verdict">{result.answer ?? result.message}</p>}
                  <Conditions conditions={result.conditions?.weather || !liveWeather ? result.conditions : { ...liveWeather, alerts: result.conditions?.alerts }} />
                  {other.data?.need === otherNeed && otherNeed && <OtherBike result={other.data} onSwitch={(kind) => chooseNeed(kind, { persist: false })} />}
                  {result.stations.some((s) => s.station_id !== result.best?.station_id) && (
                    <>
                      <p className="bk-sheet__kicker">{OTHERS[result.need ?? need]}</p>
                      <ol className="bk-options">
                        {result.stations.filter((s) => s.station_id !== result.best?.station_id).map((s) => (
                          <StationRow key={s.station_id} station={s} need={result.need ?? need} fromStation={origin.kind === 'station'} fromYou={fromYou}
                            onSelect={openStation} />
                        ))}
                      </ol>
                    </>
                  )}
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
