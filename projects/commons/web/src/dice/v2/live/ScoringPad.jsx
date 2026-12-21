import React, { useState } from 'react';
import ThrowArc from './ThrowArc.jsx';
import { BottomSheet, PlayerAvatar } from '../components/Primitives.jsx';

const INVALID_CALLS = [
  { label: 'Short', detail: 'At or before center', characteristics: ['short'] },
  { label: 'Low', detail: 'Low arc', characteristics: ['low'] },
  { label: 'Both', detail: 'Short and low', characteristics: ['short', 'low'] },
];

export default function ScoringPad({ roster, names, avatars, throwerId, heading, action = null, onRoof, showHeading = true, disabled, onRecord }) {
  const [invalid, setInvalid] = useState(false);
  const throwerOnLeft = roster.leftPlayers.includes(throwerId);
  const defenders = throwerOnLeft ? roster.rightPlayers : roster.leftPlayers;
  const throwingTeam = throwerOnLeft ? roster.leftTeam : roster.rightTeam;
  const defendingTeam = throwerOnLeft ? roster.rightTeam : roster.leftTeam;
  const record = (play) => {
    setInvalid(false);
    onRecord(play);
  };

  return (
    <section className="dv-pad" aria-label="Scoring">
      <div className={showHeading ? 'dv-pad-head' : 'dv-sr'}>
        <h2 className="dv-h2 dv-truncate">{heading}</h2>
        {action}
      </div>
      <div className="dv-pad-body">
        <div className="dv-pad-minor">
          {onRoof && <button type="button" className="dv-btn" disabled={disabled} onClick={onRoof}>Off roof</button>}
          <button type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'self_sink' })}>Self-sink</button>
          <button type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'sink' })}>Sink +1</button>
          <button type="button" className="dv-btn" disabled={disabled} onClick={() => setInvalid(true)}>Short / low</button>
        </div>
        <div className="dv-pad-grid">
          {defenders.map((id) => (
            <button key={id} className="dv-btn dv-catch" data-team={defendingTeam} disabled={disabled} onClick={() => record({ outcome: 'caught', catcherId: id })}>
              <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={32} />
              <span className="dv-truncate">{names[id]} <small>caught</small></span>
            </button>
          ))}
        </div>
        <div className="dv-finishes">
          <button type="button" className="dv-btn dv-btn-team" data-team={throwingTeam} disabled={disabled} onClick={() => record({ outcome: 'point' })}>Point +1</button>
          <button type="button" className="dv-btn dv-dead" disabled={disabled} onClick={() => record({ outcome: 'caught' })}>Dead</button>
          <button type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'miss' })}>Miss</button>
        </div>
      </div>
      <BottomSheet open={invalid} onClose={() => setInvalid(false)} title={`${names[throwerId]} threw`}>
        <div className="dv-calls">
          {INVALID_CALLS.map(({ label, detail, characteristics }) => (
            <button key={label} className="dv-btn" aria-label={label} disabled={disabled} onClick={() => record({ outcome: 'invalid', characteristics })}>
              <ThrowArc characteristics={characteristics} />
              <span>{label}<small>{detail}</small></span>
            </button>
          ))}
        </div>
      </BottomSheet>
    </section>
  );
}
