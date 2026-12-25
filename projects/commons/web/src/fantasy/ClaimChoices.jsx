import React, { useState } from 'react';

const ERRORS = {
  profile_required: 'Make a Dice profile first; its name and photo show here.',
  team_claimed: 'Someone already linked that team.',
  name_mismatch: 'That team’s manager name doesn’t match your profile. Ask an admin to link it.',
};

// The signed-in half of ClaimPanel, loaded with the suggestions. Everything shared with the
// page comes in as props: importing it here would tie this file into the page's own chunk.
export default function ClaimChoices({ data, state, TeamLogo, onClaim, onUnlink }) {
  const [choice, setChoice] = useState('');
  const team = id => data.teams.get(id);
  // The server's team list is the source of truth; the snapshot only adds logos.
  const serverTeam = id => (state.teams || []).find(t => t.team_id === id);
  const mine = state.mine
    ? { ...team(state.mine.team_id), id: state.mine.team_id, name: serverTeam(state.mine.team_id)?.name ?? team(state.mine.team_id)?.name }
    : null;
  const open = (state.teams || []).filter(t => !t.claimed && t.can_claim);
  const best = open.find(t => t.score >= 0.6);
  if (mine) {
    return (
      <p className="fx-small fx-linked">{mine.name} · <button type="button" className="fx-text-button" disabled={state.busy}
        onClick={() => onUnlink(mine.id)}>Unlink</button></p>
    );
  }
  return (
    <section className="fx-claim" aria-label="Your team">
      <h3>Your team</h3>
      {!state.has_profile && <p className="fx-small">{ERRORS.profile_required} <a href="/dice">Open Dice</a></p>}
      {!mine && state.has_profile && (
        <>
          {best && (
            <div className="fx-claim-row">
              <TeamLogo team={team(best.team_id) || { name: best.name }} side={0} size={32} />
              <span>Is this you? <b>{best.name}</b>{best.manager && <small> · {best.manager}</small>}</span>
              <button type="button" className="fx-claim-primary" disabled={state.busy}
                onClick={() => onClaim(best.team_id)}>That’s me</button>
            </div>
          )}
          {open.length ? (
          <div className="fx-claim-row">
            <label htmlFor="fx-claim-pick">{best ? 'Different team' : 'Pick your team'}</label>
            <select id="fx-claim-pick" value={choice} onChange={event => setChoice(event.target.value)}>
              <option value="">Choose…</option>
              {open.map(t => <option key={t.team_id} value={t.team_id}>{t.name}{t.manager ? ` (${t.manager})` : ''}</option>)}
            </select>
            <button type="button" disabled={!choice || state.busy} onClick={() => onClaim(Number(choice))}>Link</button>
          </div>
          ) : <p className="fx-small">No open team matches your profile name. Ask an admin to link yours.</p>}
        </>
      )}
      {state.failure && <p className="fx-small" role="alert">{ERRORS[state.failure] || 'That didn’t work. Try again.'}</p>}
    </section>
  );
}
