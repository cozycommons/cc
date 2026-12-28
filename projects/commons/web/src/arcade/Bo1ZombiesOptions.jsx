import React from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { ZOMBIES_RULES, normalizeRules, supportsZombiesOptions } from '../../../backend/arcade/bo1_web/zombies-options.mjs';

export default function Bo1ZombiesOptions({ map, value, disabled = false, onChange }) {
  if (!supportsZombiesOptions(map)) return null;
  const active = normalizeRules(value);
  const toggle = (key, checked) => onChange(checked ? normalizeRules([...active, key]) : active.filter((item) => item !== key));

  return (
    <details className="cod-details">
      <summary>{active.length ? `Custom rules · ${active.length} on` : 'Custom rules'}</summary>
      <div className="cod-checks" role="group" aria-label="Custom rules">
        {ZOMBIES_RULES.map(({ key, label }) => (
          <label key={key} className="cod-check">
            <Checkbox checked={active.includes(key)} disabled={disabled} onCheckedChange={(checked) => toggle(key, Boolean(checked))} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      {active.length > 0 && (
        <div className="cod-row">
          <span>For games you play alone. They do not count as best rounds.</span>
          <button type="button" className="halo-btn" disabled={disabled} onClick={() => onChange([])}>Reset</button>
        </div>
      )}
    </details>
  );
}
