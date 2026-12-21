import React, { useCallback, useState } from 'react';
import { Bike, SquareParking, Zap } from 'lucide-react';

const KEY = 'cozy-bikes.need';
const NEEDS = ['bike', 'ebike', 'dock'];

export const MODES = [
  { key: 'bike', label: 'Bikes', Icon: Bike },
  { key: 'ebike', label: 'E-bikes', Icon: Zap },
  { key: 'dock', label: 'Docks', Icon: SquareParking },
];

export const modeOf = (need) => (need === 'dock' ? 'dock' : 'bike');

// ?need= wins (shared links), then the last choice on this device, then bike.
export function useNeed() {
  const [need, setState] = useState(() => {
    const query = new URLSearchParams(window.location.search).get('need');
    if (NEEDS.includes(query)) return query;
    try {
      const saved = window.localStorage.getItem(KEY);
      if (NEEDS.includes(saved)) return saved;
    } catch { /* storage blocked: use the default */ }
    return 'bike';
  });
  const setNeed = useCallback((next) => {
    setState(next);
    try { window.localStorage.setItem(KEY, next); } catch { /* storage blocked: still works this visit */ }
  }, []);
  return [need, setNeed];
}

// Compact single-row mode switch: Bikes, E-bikes, or Docks.
export default function ModeSwitch({ need, setNeed, onPick }) {
  const pick = (key) => {
    setNeed(key);
    onPick?.(key);
  };
  return (
    <div className="bk-mode" role="radiogroup" aria-label="I need">
      {MODES.map(({ key, label, Icon }) => (
        <button key={key} type="button" role="radio" aria-checked={need === key}
          className={`bk-mode__pill bk-mode__pill--${key}`} onClick={() => pick(key)}>
          <Icon size={16} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}
