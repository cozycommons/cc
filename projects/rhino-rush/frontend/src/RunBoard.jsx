import React, { useState } from 'react';
import { Trophy } from 'lucide-react';
import { clock } from './runs.js';

function Runs({ title, runs }) {
  return (
    <>
      <b>{title}</b>
      <ol>
        {runs.map((run, i) => (
          <li key={i}>
            <span>Level {run.level}</span>
            <span>{run.score.toLocaleString()} pts</span>
            <span>{clock(run.duration_ms)}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

export default function RunBoard({ signedIn }) {
  const [board, setBoard] = useState(null);
  const [failed, setFailed] = useState(false);
  async function load() {
    setFailed(false);
    try {
      const response = await fetch('/api/rhino-rush/scores');
      if (!response.ok) throw new Error('Scores unavailable.');
      setBoard(await response.json());
    } catch {
      setFailed(true);
    }
  }
  return (
    <details className="rhino-credits rhino-runs" onToggle={(e) => e.currentTarget.open && load()}>
      <summary aria-label="Runs" title="Runs">
        <Trophy size={18} />
      </summary>
      <div>
        {failed ? (
          <p role="alert">Couldn’t load the runs.</p>
        ) : !board ? (
          <p role="status">Loading…</p>
        ) : !board.stats.runs ? (
          <p>No runs yet. Clear a level to add the first.</p>
        ) : (
          <>
            <Runs title="Best of the last 500" runs={board.top} />
            <Runs title="Latest runs" runs={board.recent} />
            <p>Levels cleared since the start: {board.stats.runs.toLocaleString()}</p>
          </>
        )}
        {!signedIn && <p>Sign in to save yours. Names are never shown.</p>}
      </div>
    </details>
  );
}
