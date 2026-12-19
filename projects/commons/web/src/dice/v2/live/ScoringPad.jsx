import React, { useEffect, useState } from 'react';
import { PlayerAvatar } from '../components/Primitives.jsx';

const INVALID_CALLS = [
  { label: 'Short', characteristics: ['short'] },
  { label: 'Low', characteristics: ['low'] },
  { label: 'Both', characteristics: ['short', 'low'] },
];

function PersonButton({ id, names, avatars, team, onClick, disabled }) {
  return (
    <button type="button" className="dv-btn dv-btn-person" data-team={team} disabled={disabled} onClick={onClick}>
      <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={30} />
      <span className="dv-truncate">{names[id] || 'Player'}</span>
    </button>
  );
}

export default function ScoringPad({ roster, names, avatars, throwerId, heading, sinkPoints, action = null, disabled, onRecord }) {
  const [step, setStep] = useState('outcome');
  const [kickerId, setKickerId] = useState(null);

  useEffect(() => {
    setStep('outcome');
    setKickerId(null);
  }, [throwerId]);

  const throwerOnLeft = roster.leftPlayers.includes(throwerId);
  const throwers = throwerOnLeft ? roster.leftPlayers : roster.rightPlayers;
  const defenders = throwerOnLeft ? roster.rightPlayers : roster.leftPlayers;
  const throwingTeam = throwerOnLeft ? roster.leftTeam : roster.rightTeam;
  const defendingTeam = throwerOnLeft ? roster.rightTeam : roster.leftTeam;
  const teammateOf = (id) => defenders.find((defender) => defender !== id);

  const record = (play) => {
    setStep('outcome');
    setKickerId(null);
    onRecord(play);
  };
  const recordFifa = (fifa) => record({ outcome: 'fifa', fifa });
  const person = (id, team, onClick) => (
    <PersonButton key={id} id={id} names={names} avatars={avatars} team={team} disabled={disabled} onClick={onClick} />
  );

  const headings = {
    outcome: heading,
    caught: 'Who caught it?',
    fifa: 'How did the kick end?',
    saver: `${names[kickerId] || 'Player'} kicked. Who saved it?`,
    invalid: 'What was wrong with it?',
  };

  return (
    <section className="dv-pad" aria-label="Scoring">
      <div className="dv-pad-head">
        <h2 className="dv-h2 dv-truncate">{headings[step]}</h2>
        {step === 'outcome' ? action : (
          <button type="button" className="dv-pad-back" onClick={() => setStep(step === 'saver' ? 'fifa' : 'outcome')}>Back</button>
        )}
      </div>

      <div className="dv-pad-body">
        {step === 'outcome' && (
          <>
            <div className="dv-pad-minor">
              <button type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'sink' })}>
                Sink <b>+{sinkPoints}</b>
              </button>
              <button type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'self_sink' })}>Self-sink</button>
              <button type="button" className="dv-btn" disabled={disabled} onClick={() => setStep('invalid')}>Short or low</button>
            </div>
            <div className="dv-pad-grid">
              <button type="button" className="dv-btn" disabled={disabled} onClick={() => setStep('caught')}>Table hit</button>
              <button type="button" className="dv-btn" disabled={disabled} onClick={() => setStep('fifa')}>FIFA</button>
              <button type="button" className="dv-btn dv-btn-team" data-team={throwingTeam} disabled={disabled} onClick={() => record({ outcome: 'point' })}>
                Point <b>+1</b>
              </button>
              <button type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'miss' })}>Miss</button>
            </div>
          </>
        )}

        {step === 'caught' && (
          <>
            <div className="dv-pad-grid">
              {defenders.map((id) => person(id, defendingTeam, () => record({ outcome: 'caught', catcherId: id })))}
            </div>
            <button type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'caught' })}>
              Nobody, dead ball
            </button>
          </>
        )}

        {step === 'fifa' && (
          <div className="dv-pad-body" style={{ '--people': defenders.length }}>
            <div className="dv-fifa" role="group" aria-label="Goal, who kicked">
              <p className="dv-fifa-label">Goal<small>who kicked</small></p>
              {defenders.map((id) => person(id, defendingTeam, () => recordFifa({ finish: 'goal', kicker_id: id })))}
            </div>
            {defenders.length > 1 && (
              <div className="dv-fifa" role="group" aria-label="Catch, who caught">
                <p className="dv-fifa-label">Catch<small>who caught</small></p>
                {defenders.map((id) => person(id, defendingTeam, () => recordFifa({
                  finish: 'kick_catch', kicker_id: teammateOf(id), catcher_id: id,
                })))}
              </div>
            )}
            <div className="dv-fifa" role="group" aria-label="Saved, who kicked">
              <p className="dv-fifa-label">Saved<small>who kicked</small></p>
              {defenders.map((id) => person(id, defendingTeam, () => { setKickerId(id); setStep('saver'); }))}
            </div>
          </div>
        )}

        {step === 'saver' && (
          <div className="dv-pad-grid">
            {throwers.map((id) => person(id, throwingTeam, () => recordFifa({
              finish: 'goal_saved', kicker_id: kickerId, saver_id: id,
            })))}
          </div>
        )}

        {step === 'invalid' && (
          <div className="dv-pad-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            {INVALID_CALLS.map(({ label, characteristics }) => (
              <button key={label} type="button" className="dv-btn" disabled={disabled} onClick={() => record({ outcome: 'invalid', characteristics })}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
