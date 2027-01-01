import React, { useEffect, useState } from 'react';
import { claimTeam, releaseTeam, signIn, signedInToken, suggestions } from './claims.js';
import { TeamLogo } from './parts.jsx';

// Link your Dice profile to your ESPN team: suggest a match, show it only after you confirm.
export default function ClaimPanel({ apiUrl, data, onChange }) {
  const [state, setState] = useState({ status: apiUrl ? 'checking' : 'off' });

  const refresh = async () => {
    const token = await signedInToken();
    if (!token) return setState({ status: 'signed-out' });
    try {
      const [suggested, { default: Choices }] = await Promise.all([suggestions(apiUrl, token), import('./ClaimChoices.jsx')]);
      setState({ status: 'ready', Choices, ...suggested });
    } catch (error) {
      setState({ status: error.status === 401 ? 'signed-out' : 'error' });
    }
  };
  useEffect(() => { if (apiUrl) refresh(); }, [apiUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state.status === 'off') return null;
  if (state.status === 'checking') {
    return (
      <section className="fx-claim" aria-label="Your team" aria-busy="true">
        <h3>Your team</h3>
        <p className="fx-small">Checking…</p>
      </section>
    );
  }
  if (state.status === 'error') {
    return (
      <section className="fx-claim" aria-label="Your team">
        <h3>Your team</h3>
        <p className="fx-small">Team linking isn’t available right now. <button type="button" onClick={refresh}>Retry</button></p>
      </section>
    );
  }
  if (state.status === 'signed-out') {
    return (
      <p className="fx-small fx-linked" aria-label="Your team"><button type="button" className="fx-text-button" onClick={() => signIn()}>Sign in</button> to link your team</p>
    );
  }

  // Ask for the token at click time: Supabase refreshes sessions in the background.
  const run = async action => {
    try {
      setState(current => ({ ...current, busy: true, failure: null }));
      const token = await signedInToken();
      if (!token) return setState({ status: 'signed-out' });
      await action(token);
      await refresh();
      onChange();
    } catch (error) {
      if (error.status === 401) return refresh();
      setState(current => ({ ...current, busy: false, failure: error.detail || 'unknown' }));
    }
  };
  const season = state.season ?? data.year;
  const { Choices } = state;
  return <Choices data={data} state={state} TeamLogo={TeamLogo}
    onClaim={teamId => run(token => claimTeam(apiUrl, token, season, teamId))}
    onUnlink={teamId => run(token => releaseTeam(apiUrl, token, season, teamId))} />;
}
