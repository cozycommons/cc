import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Briefcase, ClipboardPaste, Clock, Home, Link2, LocateFixed, MapPin, Navigation, Route, Search, X } from 'lucide-react';
import { getJson, inServiceArea } from './live.js';
import { extractMapUrl, isMapLink } from './mapLink.js';

// Same folding as the API's /bikes/stations search: "west 31st street" finds "W 31 St".
const WORDS = { street: 'st', avenue: 'ave', av: 'ave', east: 'e', west: 'w', north: 'n', south: 's',
  place: 'pl', boulevard: 'blvd', road: 'rd', square: 'sq', and: '&' };
const OSM_CITIBIKE = /^citi\s*bike\b/i;
const LOCAL_ZIP = /\b(?:(?:10[0-4]|11[0-6]|073)\d{2}|07030)\b/;

export const searchWords = (text) => (text.toLowerCase().match(/[a-z0-9&]+/g) || [])
  .map((w) => WORDS[w] ?? w.replace(/^(\d+)(st|nd|rd|th)$/, '$1'));

export function matches(name, words) {
  const tokens = searchWords(name);
  return words.every((w) => (/^\d+$/.test(w) ? tokens.includes(w) : tokens.some((t) => t.startsWith(w))));
}

function stationBadge(stations, i, need) {
  if (stations.flags[i] & 4) return 'Stale';
  if (need === 'dock') return `${stations.docks[i]} docks`;
  if (need === 'ebike') return `${stations.ebikes[i]} e-bikes`;
  return `${stations.bikes[i]} bikes · ${stations.docks[i]} docks`;
}

// Stations from the live feed first (with live counts), then deduplicated addresses
// and places from /bikes/places (skipping OSM's duplicate "Citi Bike - ..." POIs).
export function usePlaceResults(text, stations, near = null, need = 'bike') {
  const [answer, setAnswer] = useState(null);
  const trimmed = text.trim();
  const lat = inServiceArea(near) ? near.lat.toFixed(2) : undefined;
  const lng = inServiceArea(near) ? near.lng.toFixed(2) : undefined;
  const enabled = trimmed.length >= 2;
  const sameQuery = enabled && answer?.query === trimmed;
  const current = sameQuery && answer.lat === lat && answer.lng === lng;
  const searching = enabled && (!current || !answer.done);
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    let pending = trimmed.length >= 3 ? 2 : 1;
    let upgraded = false;
    let failed = false;
    const load = async (external) => {
      const body = await getJson('places', { q: trimmed.slice(0, 80), limit: 8, lat, lng, external }).catch(() => null);
      if (!active || upgraded) return;
      pending -= 1;
      const valid = Array.isArray(body?.places);
      upgraded = external && valid;
      failed ||= !valid;
      const state = { query: trimmed, lat, lng, done: upgraded || !pending, error: failed && !upgraded };
      // The live response includes ranked local rows. A late local response must never replace it.
      setAnswer((prev) => ({
        ...state,
        places: valid && (body.places.length || state.done) ? body.places : prev?.query === trimmed ? prev.places : [],
      }));
    };
    const local = setTimeout(() => load(false), 120);
    const live = pending === 2 ? setTimeout(() => load(true), 350) : null;
    return () => { active = false; clearTimeout(local); clearTimeout(live); };
  }, [enabled, trimmed, lat, lng]);

  const found = useMemo(() => {
    const words = searchWords(trimmed);
    if (!words.length || !stations) return [];
    const out = [];
    for (let i = 0; i < stations.name.length; i += 1) {
      if (matches(stations.name[i], words)) {
        out.push({
          name: stations.name[i],
          lat: stations.lat[i],
          lng: stations.lng[i],
          station: stations.id[i],
          detail: stationBadge(stations, i, need),
          kind: 'station',
        });
        if (out.length >= 4) break;
      }
    }
    return out;
  }, [trimmed, stations, need]);

  const filteredPlaces = useMemo(() => (
    (sameQuery ? answer.places : [])
      .filter((p) => p.kind !== 'bicycle_rental' && !OSM_CITIBIKE.test(p.label))
      .slice(0, 5)
      .map((p) => ({ name: p.label, lat: p.lat, lng: p.lng, detail: p.detail || p.area || null, kind: p.kind || 'place' }))
  ), [sameQuery, answer]);

  return { results: [...found, ...filteredPlaces], searching, error: current && answer.error };
}

// Shared by the map and both trip fields. Never send a pasted URL to the geocoder.
export function useSearchInput({ input, text, setText, setFocused, stations, near, need, onImport, onPick }) {
  const linkDetected = Boolean(onImport && isMapLink(text));
  const unsupported = !linkDetected && (extractMapUrl(text) || /^(?:\w+:\/\/|www\.)/i.test(text));
  const { results, searching, error } = usePlaceResults(linkDetected || unsupported ? '' : text, stations, near, need);
  const empty = !linkDetected && !searching && !results.length && text.trim().length >= 2;
  const status = unsupported ? 'Paste a Google Maps or Apple Maps link, or an address.'
    : results.length ? null : searching ? 'Searching…' : error ? 'Search is unavailable. Try again.'
      : empty ? 'No matches. Try a street address, cross street, or paste a Maps link.' : null;
  const queued = useRef(null);
  const cancelEnter = () => { queued.current = null; };
  // Local branches have no ZIP. Wait for a verified external response before accepting Enter.
  const first = LOCAL_ZIP.test(text) && (searching || error) ? null : results[0];
  useEffect(() => {
    if (queued.current === null) return;
    const pick = queued.current === text && first;
    if (pick || queued.current !== text || !searching) cancelEnter();
    if (pick) {
      onPick(pick);
      input.current?.blur();
    }
  }, [text, first, searching, onPick, input]);
  const paste = (value) => {
    if (onImport && isMapLink(value)) {
      onImport(value);
      return;
    }
    setText(value.trim());
    setFocused(true);
    input.current?.focus();
  };
  const onPaste = (event) => {
    const value = event.clipboardData?.getData('text');
    if (!onImport || !isMapLink(value)) return;
    event.preventDefault();
    paste(value);
  };
  const enter = (event) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    cancelEnter();
    if (linkDetected) onImport(text);
    else if (first) {
      onPick(first);
      input.current?.blur();
    } else if (searching) queued.current = text;
  };
  return { linkDetected, results, status, empty, paste, onPaste, enter, cancelEnter };
}

// One tap to bring in a link copied from Google or Apple Maps, and the hint that it works.
export function PasteLinkRow({ onPaste }) {
  const [hint, setHint] = useState(null);
  const paste = async () => {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      setHint('Press and hold the search box, then Paste.');
      return;
    }
    setHint(null);
    onPaste(text);
  };
  return (
    <li className="bk-search__item">
      <button type="button" className="bk-search__pick" onClick={paste}>
        <ClipboardPaste size={14} aria-hidden="true" />
        <span className="bk-search__name">Paste a Maps link</span>
        <small role={hint ? 'status' : undefined}>{hint ?? 'Google or Apple'}</small>
      </button>
    </li>
  );
}

const SLOT_NAMES = { home: 'Home', work: 'Work' };

// Floating map search bar with overlay autocomplete, pinned Home/Work shortcuts,
// recent places, and one-tap Trip mode.
export default function PlaceSearch({
  stations, origin, near = origin, need = 'bike', recents = [], saved = {},
  onPick, onPlanTo, onOpenPlan, onClear, onClearSaved, onImportLink,
  pinning = null, you = null, onPinSlot, onPinPick, onPinCancel,
}) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const wrap = useRef(null);
  const input = useRef(null);
  // Tapping anywhere else closes the search. While setting Home or Work it also gives that up,
  // except on the map, where the next tap may be the place itself.
  useEffect(() => {
    if (!focused && !pinning) return undefined;
    const onDown = (event) => {
      if (!wrap.current || wrap.current.contains(event.target)) return;
      setFocused(false);
      if (pinning && !event.target.closest?.('.bk-map2')) onPinCancel();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [focused, pinning, onPinCancel]);

  // Setting Home or Work borrows this box: the next place picked is saved, not searched from.
  useEffect(() => {
    if (!pinning) return;
    setText('');
    setFocused(true);
    input.current?.focus();
  }, [pinning]);

  const pick = (place) => {
    if (pinning) onPinPick(place);
    else onPick(place);
    setText('');
    setFocused(false);
  };

  const planTo = (event, place) => {
    event.stopPropagation();
    onPlanTo?.(place);
    setText('');
    setFocused(false);
  };

  const savedEntries = [
    saved.home ? { slot: 'home', label: 'Home', Icon: Home, place: saved.home } : null,
    saved.work ? { slot: 'work', label: 'Work', Icon: Briefcase, place: saved.work } : null,
  ].filter(Boolean);

  const importText = (raw) => {
    onImportLink?.(raw);
    setText('');
    setFocused(false);
    input.current?.blur();
  };

  const { linkDetected, results, status, empty, paste, onPaste, enter, cancelEnter } = useSearchInput({
    input, text, setText, setFocused, stations, near, need, onImport: onImportLink && importText, onPick: pick,
  });
  const showPicked = !focused && !pinning && origin && origin.kind !== 'you';
  const isIdleEmpty = focused && text.trim().length === 0;
  const showSaved = isIdleEmpty && !pinning && savedEntries.length > 0;
  const showRecents = isIdleEmpty && recents.length > 0;
  const showResults = focused && results.length > 0;
  const showPaste = (isIdleEmpty || (focused && empty)) && !pinning && Boolean(onImportLink);

  return (
    <div className="bk-search bk-search--overlay" ref={wrap}>
      {showPicked ? (
        <div className="bk-searchbar">
          <button type="button" className="bk-searchbar__picked" onClick={() => { setFocused(true); setTimeout(() => input.current?.focus(), 0); }}>
            <MapPin size={17} aria-hidden="true" />
            <span>{origin.name}</span>
          </button>
          {onClear && (
            <button type="button" className="bk-searchbar__icon" onClick={onClear} aria-label="Clear search">
              <X size={17} aria-hidden="true" />
            </button>
          )}
          {onOpenPlan && (
            <button type="button" className="bk-searchbar__plan" onClick={onOpenPlan} aria-label="Plan a trip">
              <Route size={16} aria-hidden="true" />
              <span>Trip</span>
            </button>
          )}
        </div>
      ) : (
        <div className="bk-searchbar">
          <Search size={17} className="bk-searchbar__lead" aria-hidden="true" />
          <input ref={input} className="bk-searchbar__input" type="search" autoComplete="off"
            aria-label={pinning ? `${SLOT_NAMES[pinning]} address or station` : 'Search an address, place or station'}
            placeholder={pinning ? `Your ${pinning} address or station` : 'Search or paste a Maps link'} value={text}
            onFocus={() => setFocused(true)}
            onChange={(e) => { setText(e.target.value); setFocused(true); }}
            onBlur={cancelEnter} onPaste={onPaste} enterKeyHint="go"
            onKeyDown={(e) => {
              if (e.key === 'Escape') { setFocused(false); input.current?.blur(); if (pinning) onPinCancel(); }
              else enter(e);
            }} />
          {text && (
            <button type="button" className="bk-searchbar__icon" onClick={() => { setText(''); input.current?.focus(); }}
              aria-label="Clear search text">
              <X size={16} aria-hidden="true" />
            </button>
          )}
          {pinning ? (
            <button type="button" className="bk-searchbar__plan" onClick={() => { setFocused(false); onPinCancel(); }}>Cancel</button>
          ) : onOpenPlan && (
            <button type="button" className="bk-searchbar__plan" onClick={onOpenPlan} aria-label="Plan a trip">
              <Route size={16} aria-hidden="true" />
              <span>Trip</span>
            </button>
          )}
        </div>
      )}

      {(pinning || (focused && (status || linkDetected || showResults || showSaved || showRecents || showPaste))) && (
        <div className="bk-dropdown" role="region" aria-label="Search suggestions">
          {pinning && (
            <div className="bk-pinning">
              <b role="status">Setting {SLOT_NAMES[pinning]}</b>
              <div className="bk-pill-group" role="radiogroup" aria-label="Save as">
                {Object.entries(SLOT_NAMES).map(([slot, label]) => (
                  <button key={slot} type="button" role="radio" aria-checked={pinning === slot} className="bk-pill-opt"
                    onClick={() => onPinSlot(slot)}>{label}</button>
                ))}
              </div>
              <span>Saved on this device. Searches may use outside map services.</span>
            </div>
          )}
          {pinning && you && isIdleEmpty && (
            <ul className="bk-search__results">
              <li className="bk-search__item">
                <button type="button" className="bk-search__pick" onClick={() => pick({ name: `${SLOT_NAMES[pinning]} (saved location)`, lat: you.lat, lng: you.lng })}>
                  <LocateFixed size={14} aria-hidden="true" />
                  <span className="bk-search__name">Where I am now</span>
                </button>
              </li>
            </ul>
          )}
          {focused && status && <p className="bk-search__status" role="status">{status}</p>}
          {showPaste && <ul className="bk-search__results"><PasteLinkRow onPaste={paste} /></ul>}
          {linkDetected && (
            <ul className="bk-search__results">
              <li className="bk-search__item">
                <button type="button" className="bk-search__pick" onClick={() => importText(text)}>
                  <Link2 size={14} aria-hidden="true" />
                  <span className="bk-search__name">Import Google / Apple Maps link</span>
                </button>
              </li>
            </ul>
          )}
          {showSaved && (
            <>
              <p className="bk-dropdown__head">Saved</p>
              <ul className="bk-search__results">
                {savedEntries.map(({ slot, label, Icon, place }) => (
                  <li key={slot} className="bk-search__item">
                    <button type="button" className="bk-search__pick" onClick={() => pick(place)}>
                      <Icon size={14} aria-hidden="true" />
                      <span className="bk-search__name">{label}</span>
                      <small>{place.name}</small>
                    </button>
                    {onPlanTo && (
                      <button type="button" className="bk-search__go" onClick={(e) => planTo(e, place)}
                        aria-label={`Plan trip to ${label}`} title={`Plan trip to ${label}`}>
                        <Navigation size={14} aria-hidden="true" />
                      </button>
                    )}
                    {onClearSaved && (
                      <button type="button" className="bk-search__remove" onClick={(e) => { e.stopPropagation(); onClearSaved(slot); }}
                        aria-label={`Remove ${label}`}>
                        <X size={13} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
          {showRecents && <p className="bk-dropdown__head">Recent</p>}
          {(showResults || showRecents) && (
            <ul className="bk-search__results">
              {(showRecents ? recents : results).map((r) => (
                <li key={`${r.station ?? ''}${r.name}${r.lat},${r.lng}`} className="bk-search__item">
                  <button type="button" className="bk-search__pick bk-search__result" onClick={() => pick(r)}>
                    {showRecents ? <Clock size={14} aria-hidden="true" /> : <MapPin size={14} aria-hidden="true" />}
                    <span className="bk-search__name">{r.name}</span>
                    {r.detail && <small className={r.station ? 'is-station' : undefined}>{r.detail}</small>}
                  </button>
                  {onPlanTo && !pinning && (
                    <button type="button" className="bk-search__go" onClick={(e) => planTo(e, r)}
                      aria-label={`Plan trip to ${r.name}`} title={`Plan trip to ${r.name}`}>
                      <Navigation size={14} aria-hidden="true" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
