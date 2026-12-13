import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getCues, saveCues } from './coachApi';

export default function CoachCueOverlay({ token, gameId = 'valorant' }) {
  const [cues, setCues] = useState([]);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    getCues(token, gameId)
      .then((doc) => {
        if (!cancelled) setCues(doc.active_cues_json || []);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [token, gameId]);

  async function persist(next) {
    setSaving(true);
    setError('');
    try {
      const saved = await saveCues(token, { gameId, activeCues: next });
      setCues(saved.active_cues_json || next);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleAdd(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    await persist([...cues, { text, done: false }]);
  }

  return (
    <main className="coach-cue-page">
      <div className="coach-cue-header">
        <h1>Sticky Cues · {gameId.toUpperCase()}</h1>
        <Link to="/coach" className="coach-link">
          Open Coach
        </Link>
      </div>
      {error && <p className="coach-error">{error}</p>}
      <ul className="coach-cue-list">
        {cues.map((cue, idx) => (
          <li key={`${cue.text}-${idx}`} className={cue.done ? 'coach-cue-item is-done' : 'coach-cue-item'}>
            <label>
              <input
                type="checkbox"
                checked={Boolean(cue.done)}
                disabled={saving}
                onChange={() => {
                  const next = cues.map((c, i) => (i === idx ? { ...c, done: !c.done } : c));
                  persist(next);
                }}
              />
              <span>{cue.text}</span>
            </label>
            <button
              type="button"
              className="coach-icon-btn"
              aria-label={`Remove ${cue.text}`}
              disabled={saving}
              onClick={() => persist(cues.filter((_, i) => i !== idx))}
            >
              ×
            </button>
          </li>
        ))}
        {!cues.length && <li className="coach-muted">No active cues yet — add 1–2 crisp reminders below.</li>}
      </ul>
      <form onSubmit={handleAdd} className="coach-inline-form">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add pre-round cue (e.g. Stop completely before shooting)"
          maxLength={120}
        />
        <button type="submit" className="coach-btn coach-btn-accent" disabled={saving || !draft.trim()}>
          Add
        </button>
      </form>
    </main>
  );
}
