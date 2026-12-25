import React, { useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Pick } from './codLobby.jsx';
import {
  ALL_START_ROUNDS,
  DEFAULT_ZOMBIES_OPTIONS,
  STOCK_START_ROUNDS,
  activeZombiesOptionLabels,
  isCustomZombiesGame,
  normalizeZombiesOptions,
  supportsZombiesOptions,
} from '../../../backend/arcade/bo1_web/zombies-options.mjs';

const STORAGE_KEY = 'arcade.bo1.zm_options';

const RULE_SWITCHES = [
  { key: 'headshotsOnly', label: 'Headshots only' },
  { key: 'noPowerups', label: 'No power-ups' },
  { key: 'doublePoints', label: 'Double points' },
  { key: 'oneHitDown', label: 'One-hit down' },
];

function readStored(key, patched) {
  try {
    return normalizeZombiesOptions(JSON.parse(localStorage.getItem(key)), { patched });
  } catch {
    return { ...DEFAULT_ZOMBIES_OPTIONS };
  }
}

function writeStored(key, options) {
  try {
    if (isCustomZombiesGame(options)) localStorage.setItem(key, JSON.stringify(options));
    else localStorage.removeItem(key);
  } catch { /* private window */ }
}

function roundChoiceLabel(round) {
  if (round === 1) return 'Round 1 (Standard)';
  if (round === 5) return 'Round 5 (Quick Start)';
  return `Round ${round}`;
}

export default function Bo1ZombiesOptions({
  map = 'zombie_theater',
  value,
  disabled = false,
  patched = false,
  onChange,
  storageKey = STORAGE_KEY,
}) {
  const [localValue, setLocalValue] = useState(() => readStored(storageKey, patched));
  if (!supportsZombiesOptions(map)) return null;

  const controlled = value !== undefined;
  const current = normalizeZombiesOptions(controlled ? value : localValue, { patched });
  const active = activeZombiesOptionLabels(current);
  const custom = active.length > 0;
  const roundChoices = (patched ? ALL_START_ROUNDS : STOCK_START_ROUNDS).map((round) => ({
    id: round,
    label: roundChoiceLabel(round),
  }));

  function update(patch) {
    const next = normalizeZombiesOptions({ ...current, ...patch }, { patched });
    if (!controlled) {
      setLocalValue(next);
      writeStored(storageKey, next);
    }
    if (onChange) onChange(next);
  }

  return (
    <details className="cod-details" open={custom || undefined}>
      <summary>{custom ? `Custom rules · ${active.length} active` : 'Custom rules'}</summary>
      <div className="cod-picks">
        <Pick
          label="Start round"
          value={current.startRound}
          options={roundChoices}
          disabled={disabled}
          onChange={(round) => update({ startRound: Number(round) })}
        />
      </div>
      <div className="cod-checks" role="group" aria-label="Custom Zombies rules">
        {RULE_SWITCHES.map(({ key, label }) => (
          <label key={key} className="cod-check">
            <Checkbox
              checked={current[key]}
              disabled={disabled}
              onCheckedChange={(checked) => update({ [key]: Boolean(checked) })}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
      {custom && (
        <div className="cod-row">
          <span>Custom games are saved in history, but do not count as best rounds.</span>
          <button
            type="button"
            className="halo-btn"
            disabled={disabled}
            onClick={() => update(DEFAULT_ZOMBIES_OPTIONS)}
          >
            Reset
          </button>
        </div>
      )}
    </details>
  );
}
