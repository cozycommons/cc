import React, { useState } from 'react';
import { Input } from '@/components/ui/input';
import { computeCmPer360 } from './fpsControls.js';
import { DEFAULT_SENSITIVITY, MOUSE_GAMES, loadMouse, mouseNumber, saveMouse } from './mouse.js';

const PROBLEMS = {
  sensitivity: 'Enter a sensitivity from 0.05 to 10.',
  dpi: 'Enter a DPI from 100 to 32000.',
};

export default function MouseSetting({ game }) {
  const [text, setText] = useState(() => {
    const { sensitivity, dpi } = loadMouse();
    return { sensitivity: String(sensitivity ?? ''), dpi: String(dpi ?? '') };
  });
  if (!MOUSE_GAMES.has(game)) return null;

  const wrong = (field) => text[field].trim() !== '' && mouseNumber(field, text[field]) === null;
  const change = (field) => (event) => {
    const next = { ...text, [field]: event.target.value };
    setText(next);
    if (next[field].trim() !== '' && mouseNumber(field, next[field]) === null) return;
    saveMouse({ ...loadMouse(), [field]: mouseNumber(field, next[field]) });
  };
  const field = (name, label, placeholder) => (
    <label className="cod-pick">
      <span>{label}</span>
      <Input
        inputMode="decimal" autoComplete="off" value={text[name]} placeholder={placeholder}
        aria-invalid={wrong(name) || undefined} aria-describedby="cod-mouse-note" onChange={change(name)}
      />
    </label>
  );

  const problem = Object.keys(PROBLEMS).find(wrong);
  const turn = computeCmPer360(mouseNumber('dpi', text.dpi), mouseNumber('sensitivity', text.sensitivity) ?? DEFAULT_SENSITIVITY);
  return (
    <div className="cod-mouse" role="group" aria-label="Mouse">
      <div className="cod-picks">
        {field('sensitivity', 'Counter-Strike sensitivity', DEFAULT_SENSITIVITY.toFixed(1))}
        {field('dpi', 'Mouse DPI (optional)', '800')}
      </div>
      <p id="cod-mouse-note" aria-live="polite">
        {problem ? PROBLEMS[problem] : `Used in every shooter here, saved in this browser.${turn ? ` A full turn takes ${turn} cm.` : ''}`}
      </p>
    </div>
  );
}
