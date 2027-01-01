import React, { useCallback, useState } from 'react';
import { Bike, SquareParking, Zap } from 'lucide-react';

const KEY = 'cozy-bikes.need';
const BIKE_KEY = 'cozy-bikes.bike';
const NEEDS = ['bike', 'ebike', 'dock'];

const stored = (key) => {
  try { return window.localStorage.getItem(key); } catch { return null; /* storage blocked: use the default */ }
};

// ?need= wins (shared links), then the last choice on this device, then bike.
// Only a tap on the mode switch is a choice: `persist: false` is for this visit alone.
export function useNeed() {
  const [need, setState] = useState(() => [new URLSearchParams(window.location.search).get('need'), stored(KEY)]
    .find((key) => NEEDS.includes(key)) ?? 'bike');
  const setNeed = useCallback((next, { persist = true } = {}) => {
    setState(next);
    if (!persist) return;
    try {
      // Parking says nothing about the bike you like, so that is kept apart. A choice saved
      // before the two were split moves over first.
      if (next !== 'dock') window.localStorage.setItem(BIKE_KEY, next);
      else if (stored(BIKE_KEY) == null && stored(KEY) === 'ebike') window.localStorage.setItem(BIKE_KEY, 'ebike');
      window.localStorage.setItem(KEY, next);
    } catch { /* storage blocked: still works this visit */ }
  }, []);
  return [need, setNeed];
}

// Whether the last bike chosen on this device was an e-bike, for the way back from Park.
export const likesEbike = () => (stored(BIKE_KEY) ?? stored(KEY)) === 'ebike';

// The same on/off switch wherever you are getting a bike: on the map and in a trip.
export function EbikeToggle({ on, onChange }) {
  return (
    <button type="button" role="switch" aria-checked={on} className="bk-ebike" onClick={() => onChange(!on)}>
      <Zap size={15} aria-hidden="true" />
      <span>E-bike</span>
      <i className="bk-ebike__track" aria-hidden="true" />
    </button>
  );
}

// One question, two answers: get a bike, or park the one you have. E-bike narrows the first;
// any open dock takes any bike, so it is not offered while parking.
export default function ModeSwitch({ need, setNeed, ebike = need === 'ebike' }) {
  const parking = need === 'dock';
  const options = [
    { key: 'bike', label: 'Get a bike', Icon: Bike, on: !parking, next: !parking ? need : ebike ? 'ebike' : 'bike' },
    { key: 'dock', label: 'Park', Icon: SquareParking, on: parking, next: 'dock' },
  ];
  const onKey = (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const other = options.findIndex((o) => !o.on);
    setNeed(options[other].next);
    event.currentTarget.children[other].focus();
  };
  return (
    <div className="bk-modebar">
      <div className="bk-mode" role="radiogroup" aria-label="What do you need?" onKeyDown={onKey}>
        {options.map(({ key, label, Icon, on, next }) => (
          <button key={key} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1}
            className={`bk-mode__pill bk-mode__pill--${key}`} onClick={() => setNeed(next)}>
            <Icon size={17} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </div>
      {!parking && <EbikeToggle on={need === 'ebike'} onChange={(on) => setNeed(on ? 'ebike' : 'bike')} />}
    </div>
  );
}
