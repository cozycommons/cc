import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Briefcase, ClipboardPaste, Clock, Home, Link2, LocateFixed, MapPin, Navigation, Route, Search, X } from 'lucide-react';
import { getJson } from './live.js';
import { isMapLink } from './mapLink.js';

// Same folding as the API's /bikes/stations search: "west 31st street" finds "W 31 St".
const WORDS = { street: 'st', avenue: 'ave', av: 'ave', east: 'e', west: 'w', north: 'n', south: 's',
  place: 'pl', boulevard: 'blvd', road: 'rd', square: 'sq', and: '&' };
const OSM_CITIBIKE = /^citi\s*bike\b/i;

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
  const [places, setPlaces] = useState([]);
  const trimmed = text.trim();
  useEffect(() => {
    if (trimmed.length < 2) { setPlaces([]); return undefined; }
    let live = true;
    const timer = setTimeout(() => {
      getJson('places', { q: trimmed, limit: 8, lat: near?.lat, lng: near?.lng })
        .then((body) => { if (live) setPlaces(body.places ?? []); }, () => {});
    }, 160);
    return () => { live = false; clearTimeout(timer); };
  }, [trimmed, near?.lat, near?.lng]);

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
    places
      .filter((p) => p.kind !== 'bicycle_rental' && !OSM_CITIBIKE.test(p.label))
      .slice(0, 5)
      .map((p) => ({ name: p.label, lat: p.lat, lng: p.lng, detail: p.area || null, kind: p.kind || 'place' }))
  ), [places]);

  return [...found, ...filteredPlaces];
}

// One tap to bring in a link copied from Google or Apple Maps, and the hint that it works.
export function PasteLinkRow({ onImport }) {
  const [hint, setHint] = useState(null);
  const paste = async () => {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      setHint('Press and hold the search box, then Paste.');
      return;
    }
    if (isMapLink(text)) onImport(text);
    else setHint('Copy a Google or Apple Maps link first, then tap here.');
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
  const linkDetected = Boolean(onImportLink && isMapLink(text));
  const results = usePlaceResults(linkDetected ? '' : text, stations, near, need);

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

  const showPicked = !focused && !pinning && origin && origin.kind !== 'you';
  const isIdleEmpty = focused && text.trim().length === 0;
  const showSaved = isIdleEmpty && !pinning && savedEntries.length > 0;
  const showRecents = isIdleEmpty && recents.length > 0;
  const showResults = focused && results.length > 0;
  const showPaste = isIdleEmpty && !pinning && Boolean(onImportLink);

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
            onPaste={(e) => {
              const pasted = e.clipboardData?.getData('text');
              if (onImportLink && isMapLink(pasted)) {
                e.preventDefault();
                importText(pasted);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { setFocused(false); input.current?.blur(); if (pinning) onPinCancel(); }
              else if (e.key === 'Enter' && linkDetected) { e.preventDefault(); importText(text); }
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

      {(linkDetected || showResults || showSaved || showRecents || showPaste || pinning) && (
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
              <span>Search above, or tap a station on the map. Kept on this device.</span>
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
          {showPaste && <ul className="bk-search__results"><PasteLinkRow onImport={importText} /></ul>}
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
                <li key={`${r.station ?? ''}${r.name}${r.lat}`} className="bk-search__item">
                  <button type="button" className="bk-search__pick" onClick={() => pick(r)}>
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
