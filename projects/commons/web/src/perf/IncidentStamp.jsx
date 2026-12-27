import React, {useRef, useState} from 'react';
import {deviceLine, stampFor} from './incident.js';

const BUTTON = {
  padding: '0.25rem 0.7rem', border: '1px solid currentColor', borderRadius: '999px',
  background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer',
};

// `details`: lines about this failure, so that a photo of the screen says what happened and not only its code.
export default function IncidentStamp({code, at, details = []}) {
  const [copied, setCopied] = useState(false);
  const [device] = useState(deviceLine);
  const text = useRef(null);
  const lines = [...details, device];
  const stamp = stampFor({code, at});
  const copy = async () => {
    try {
      await navigator.clipboard.writeText([stamp, ...lines].join('\n'));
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
      <span className="cozy-stamp-details" style={{flexBasis: '100%', order: 1, fontSize: '0.75rem', fontWeight: 500, lineHeight: 1.45, userSelect: 'text', WebkitUserSelect: 'text'}}>
        {lines.map((line) => <span key={line} style={{display: 'block'}}>{line}</span>)}
      </span>
      <button type="button" style={BUTTON} aria-label="Copy photo code" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </span>
  );
}
