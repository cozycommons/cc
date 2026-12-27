import React, {useRef, useState} from 'react';
import {stampFor} from './incident.js';

const BUTTON = {
  padding: '0.25rem 0.7rem', border: '1px solid currentColor', borderRadius: '999px',
  background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer',
};

export default function IncidentStamp({code, at}) {
  const [copied, setCopied] = useState(false);
  const text = useRef(null);
  const stamp = stampFor({code, at});
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(stamp);
      setCopied(true);
    } catch {
      getSelection()?.selectAllChildren(text.current);
    }
  };
  return (
    <span className="cozy-stamp" style={{
      display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: '0.35rem 0.6rem',
      fontSize: '0.8125rem', fontWeight: 600, whiteSpace: 'normal',
    }}>
      <code ref={text} style={{fontFamily: 'ui-monospace, monospace', userSelect: 'all'}}>{stamp}</code>
      <button type="button" style={BUTTON} aria-label="Copy photo code" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </span>
  );
}
