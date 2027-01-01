import React, { useState } from 'react';
import { Input } from '@/components/ui/input';
import { computeCmPer360 } from './fpsControls.js';
import { DEFAULT_SENSITIVITY, mouseNumber } from './mouse.js';

const PROBLEMS = {
  sensitivity: 'Enter a sensitivity from 0.05 to 10.',
  dpi: 'Enter a DPI from 100 to 32000.',
};

export default function MouseSetting({ mouse, change, keep }) {
  const [draft, setDraft] = useState({});
  const [editing, setEditing] = useState(null);
  const [onlyHere, setOnlyHere] = useState(false);

  const wrong = (name) => Boolean(draft[name]?.trim()) && mouseNumber(name, draft[name]) === null;
  const type = (name, text) => {
    setDraft((prev) => ({ ...prev, [name]: text }));
    const value = mouseNumber(name, text);
    if (value !== null || !text.trim()) change({ ...mouse, [name]: value });
  };
  const leave = (name) => {
    setEditing(null);
    if (wrong(name)) return;
    setDraft((prev) => ({ ...prev, [name]: undefined }));
    keep().then(() => setOnlyHere(false), () => setOnlyHere(true));
  };
  const field = (name, label, placeholder) => (
    <label className="cod-pick">
      <span>{label}</span>
      <Input
        inputMode="decimal" autoComplete="off" value={draft[name] ?? String(mouse[name] ?? '')} placeholder={placeholder}
        aria-invalid={(editing !== name && wrong(name)) || undefined} aria-describedby="cod-mouse-note"
        onFocus={() => setEditing(name)} onChange={(e) => type(name, e.target.value)} onBlur={() => leave(name)}
      />
    </label>
  );

  const problem = Object.keys(PROBLEMS).find((name) => editing !== name && wrong(name));
  const turn = computeCmPer360(mouse.dpi, mouse.sensitivity ?? DEFAULT_SENSITIVITY);
  return (
    <div className="cod-mouse" role="group" aria-label="Mouse">
      <div className="cod-picks">
        {field('sensitivity', 'Counter-Strike sensitivity', DEFAULT_SENSITIVITY.toFixed(1))}
        {field('dpi', 'Mouse DPI (optional)', '800')}
      </div>
      <p id="cod-mouse-note" aria-live="polite">
        {problem ? PROBLEMS[problem] : (
          `${onlyHere ? 'Your account could not be reached, so this is saved in this browser only.' : 'Saved to your account, for every game that shows this setting.'}${turn ? ` A full turn takes ${turn} cm.` : ''}`
        )}
      </p>
    </div>
  );
}
