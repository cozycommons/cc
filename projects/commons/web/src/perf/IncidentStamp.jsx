import React, {useRef, useState} from 'react';
import {QRCodeSVG} from 'qrcode.react';
import {stampFor} from './incident.js';

const BUTTON = {
  padding: '0.25rem 0.7rem', border: '1px solid currentColor', borderRadius: '999px',
  background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer',
};

export function IncidentQR({stamp}) {
  return <QRCodeSVG value={stamp.compact} size={66} level="L" fgColor="#476e80" bgColor="transparent" marginSize={4} aria-hidden="true" />;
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
