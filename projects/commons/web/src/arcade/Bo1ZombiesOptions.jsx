import React, { useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import {
  ZOMBIES_RULES,
  loadZombiesRules,
  normalizeRules,
  saveZombiesRules,
  supportsZombiesOptions,
} from '../../../backend/arcade/bo1_web/zombies-options.mjs';

export default function Bo1ZombiesOptions({
  map = 'zombie_theater',
  value,
  disabled = false,
  onChange,
}) {
  const [localRules, setLocalRules] = useState(loadZombiesRules);
  if (!supportsZombiesOptions(map)) return null;

  const controlled = value !== undefined;
  const active = normalizeRules(controlled ? value : localRules);

  function setRules(next) {
    const clean = normalizeRules(next);
    if (!controlled) {
      setLocalRules(clean);
      saveZombiesRules(clean);
    }
    if (onChange) onChange(clean);
  }

  function toggle(key, checked) {
    setRules(checked ? [...active, key] : active.filter((item) => item !== key));
  }

  return (
    <details className="cod-details">
      <summary>{active.length ? `Custom rules · ${active.length} on` : 'Custom rules'}</summary>
      <div className="cod-checks" role="group" aria-label="Custom rules">
        {ZOMBIES_RULES.map(({ key, label }) => (
          <label key={key} className="cod-check">
            <Checkbox
              checked={active.includes(key)}
              disabled={disabled}
              onCheckedChange={(checked) => toggle(key, Boolean(checked))}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
      {active.length > 0 && (
        <div className="cod-row">
          <span>Custom games do not count as best rounds.</span>
          <button type="button" className="halo-btn" disabled={disabled} onClick={() => setRules([])}>
            Reset
          </button>
        </div>
      )}
    </details>
  );
}
