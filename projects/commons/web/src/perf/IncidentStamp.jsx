import React, {useRef, useState} from 'react';
import {generate} from 'lean-qr/nano';
import {toSvgPath} from 'lean-qr/extras/svg';
import {stampFor} from './incident.js';

const BUTTON = {
  padding: '0.25rem 0.7rem', border: '1px solid currentColor', borderRadius: '999px',
  background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer',
};

export function IncidentQR({stamp}) {
  const qr = generate(stamp.compact);
  const size = qr.size + 8;
  return (
    <svg width="66" height="66" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" aria-hidden="true">
      <path transform="translate(4 4)" fill="#476e80" d={toSvgPath(qr)} />
    </svg>
  );
}

export default function IncidentStamp({code, at}) {
  const [copied, setCopied] = useState(false);
  const text = useRef(null);
  const stamp = stampFor({code, at});
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(stamp.text);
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
      <code ref={text} style={{fontFamily: 'ui-monospace, monospace', userSelect: 'all'}}>{stamp.text}</code>
      <span style={{display: 'inline-flex', background: '#eaf6f8', borderRadius: 6}}>
        <IncidentQR stamp={stamp} />
      </span>
      <button type="button" style={BUTTON} aria-label="Copy photo code" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </span>
  );
}
