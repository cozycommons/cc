import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { StickyNote } from 'lucide-react';
import SiteHeader from '../components/SiteHeader.jsx';
import CoachMascot from './CoachMascot.jsx';
import { getCues, saveCues } from './coachApi';

export default function CoachCueOverlay({ token, gameId: propGameId = 'valorant' }) {
  const [searchParams] = useSearchParams();
  const gameId = (searchParams.get('game') || propGameId || 'valorant').toLowerCase();
  const [cues, setCues] = useState([]);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    document.title = 'Sticky Cues · Cozy Coach';
  }, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    getCues(token, gameId)
      .then((doc) => {
        if (!cancelled) setCues(doc.active_cues_json || []);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, gameId]);

  async function persist(next) {
    setSaving(true);
    setError('');
    setCues(next);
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
    <div className="coach-cue-page">
      <SiteHeader
        product="Cozy Coach"
        to="/coach"
        icon={<CoachMascot size={26} tone="light" animated />}
      />
      <main className="coach-cue-card">
        <div className="coach-cue-header">
          <div>
            <h1 className="coach-cue-title">
              <StickyNote size={18} />
              Sticky Cues · {gameId.toUpperCase()}
            </h1>
            <p className="coach-muted" style={{ margin: '3px 0 0' }}>
              Keep 1–2 crisp reminders visible on a second monitor while you queue.
            </p>
          </div>
          <Link to="/coach" className="coach-btn">
            Back to Coach
          </Link>
        </div>

        {error && <div className="coach-alert coach-alert-error">{error}</div>}

        {loading ? (
          <div className="coach-skeleton-list">
            <div className="coach-skeleton-line" />
            <div className="coach-skeleton-line" />
          </div>
        ) : (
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
            {!cues.length && (
              <li className="coach-muted">No active cues yet — add 1–2 crisp reminders below.</li>
            )}
          </ul>
        )}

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
    </div>
  );
}
