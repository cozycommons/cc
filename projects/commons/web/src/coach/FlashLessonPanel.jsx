import React, { useEffect, useMemo, useState } from 'react';
import { improveFlashThrow, listPlaybooks, savePlaybook } from './coachApi';

const CHAPTERS = [
  { id: 1, label: '1. Your throw' },
  { id: 2, label: '2. Outcome' },
  { id: 3, label: '3. Better angle' },
  { id: 4, label: '4. Compare' },
];

export default function FlashLessonPanel({
  getToken,
  gameId,
  mapId,
  matchId,
  grade,
  onShowArcs,
  onUpdatedGrade,
  onClose,
}) {
  const [chapter, setChapter] = useState(1);
  const [holdingCompare, setHoldingCompare] = useState(false);
  const [loadingImprove, setLoadingImprove] = useState(false);
  const [savingPlaybook, setSavingPlaybook] = useState(false);
  const [saveSide, setSaveSide] = useState('attack');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const actual = useMemo(() => grade?.better_throw_json || {}, [grade?.better_throw_json]);
  const alternative = actual.alternative || null;

  useEffect(() => {
    setChapter(1);
    setHoldingCompare(false);
    setMessage('');
    setError('');
  }, [grade?.grade_id]);

  // Update 3D visibility instantaneously (pure `.visible` toggle for Hold-to-compare!).
  useEffect(() => {
    if (!grade) return;
    if (chapter === 1 || chapter === 2) {
      onShowArcs?.({ actual, better: alternative, showActual: true, showBetter: false });
    } else if (chapter === 3) {
      onShowArcs?.({ actual, better: alternative, showActual: false, showBetter: Boolean(alternative) });
    } else {
      onShowArcs?.({
        actual,
        better: alternative,
        showActual: holdingCompare,
        showBetter: !holdingCompare && Boolean(alternative),
      });
    }
  }, [grade, actual, alternative, chapter, holdingCompare, onShowArcs]);

  async function handleFindBetter() {
    if (!grade) return;
    const reqGradeId = grade.grade_id;
    setLoadingImprove(true);
    setError('');
    setMessage('');
    try {
      const res = await improveFlashThrow(getToken(), {
        game_id: gameId,
        map_id: mapId,
        match_id: matchId || undefined,
        grade_id: reqGradeId,
      });
      if (res.alternative) {
        const updated = {
          ...grade,
          better_throw_json: {
            ...actual,
            alternative: res.alternative,
          },
        };
        onUpdatedGrade?.(updated);
        setChapter(3);
      } else {
        setMessage(res.note || 'No strictly better pop-flash angle found.');
      }
    } catch (err) {
      setError(err.message || 'Could not search alternative throw');
    } finally {
      setLoadingImprove(false);
    }
  }

  async function handleSaveToPlaybook() {
    const targetThrow = alternative || actual;
    if (!mapId || !targetThrow) return;
    setSavingPlaybook(true);
    setError('');
    setMessage('');
    try {
      // Refetch latest playbook for (mapId, saveSide) so we never overwrite notes or other throws.
      const res = await listPlaybooks(getToken(), gameId, mapId);
      const existing = (res.playbooks || []).find((p) => p.map_id === mapId && p.side === saveSide);
      const throwsList = Array.isArray(existing?.saved_throws_json) ? existing.saved_throws_json : [];
      const entry = {
        label: `R${(grade?.round_num ?? 0) + 1} ${targetThrow.kind || 'flash'} (${Math.round(targetThrow.yaw_deg ?? 0)}° / ${Math.round(targetThrow.pitch_deg ?? 0)}°)`,
        kind: targetThrow.kind || 'overhand',
        origin_cm: targetThrow.origin_cm || actual.origin_cm || [0, 0, 0],
        yaw_deg: targetThrow.yaw_deg ?? 0,
        pitch_deg: targetThrow.pitch_deg ?? 0,
        verdict: targetThrow.verdict || actual.verdict || '',
        saved_at: new Date().toISOString(),
      };
      const nextThrows = [...throwsList, entry].slice(-64);
      await savePlaybook(getToken(), mapId, saveSide, {
        gameId,
        planJson: existing?.plan_json || {},
        savedThrowsJson: nextThrows,
      });
      setMessage(
        throwsList.length >= 64
          ? `Saved to ${mapId} (${saveSide}) playbook (64-throw cap reached; oldest entry trimmed).`
          : `Saved to ${mapId} (${saveSide}) playbook.`,
      );
    } catch (err) {
      setError(err.message || 'Could not save to playbook');
    } finally {
      setSavingPlaybook(false);
    }
  }

  if (!grade) return null;

  return (
    <div className="coach-lesson-panel">
      <div className="coach-study-sidebar-head">
        <h4>
          Teach Me This Throw · R{(grade.round_num ?? 0) + 1} ({grade.grade})
        </h4>
        <button type="button" className="coach-icon-btn" aria-label="Close lesson" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="coach-inspector-tabs">
        {CHAPTERS.map((c) => (
          <button
            key={c.id}
            type="button"
            className={chapter === c.id ? 'coach-tab-sm is-active' : 'coach-tab-sm'}
            onClick={() => setChapter(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>

      <div className="coach-lesson-body">
        {chapter === 1 && (
          <p>
            You threw <strong>{grade.ability}</strong> at yaw <strong>{Math.round(actual.yaw_deg ?? 0)}°</strong>. The
            amber arc in 3D shows your recorded trajectory.
          </p>
        )}

        {chapter === 2 && <p>{actual.verdict || 'No enemy was blinded by this throw.'}</p>}

        {chapter === 3 && (
          <div>
            {alternative ? (
              <p>
                <strong>{alternative.kind === 'underhand' ? 'Right-click' : 'Left-click'}</strong> at{' '}
                <strong>{Math.round(alternative.yaw_deg)}° yaw</strong>,{' '}
                <strong>{Math.round(alternative.pitch_deg)}° pitch</strong>: {alternative.verdict}
              </p>
            ) : (
              <div>
                <p className="coach-muted">Search calibrated bounce angles against the map&apos;s collision mesh &amp; active smokes.</p>
                <button
                  type="button"
                  className="coach-btn coach-btn-accent"
                  disabled={loadingImprove}
                  onClick={handleFindBetter}
                >
                  {loadingImprove ? 'Searching angles…' : 'Find Better Throw'}
                </button>
              </div>
            )}
          </div>
        )}

        {chapter === 4 && (
          <div className="coach-stack">
            {alternative ? (
              <>
                <button
                  type="button"
                  className={holdingCompare ? 'coach-btn' : 'coach-btn coach-btn-accent'}
                  onPointerDown={() => setHoldingCompare(true)}
                  onPointerUp={() => setHoldingCompare(false)}
                  onPointerLeave={() => setHoldingCompare(false)}
                  onPointerCancel={() => setHoldingCompare(false)}
                  onBlur={() => setHoldingCompare(false)}
                  onKeyDown={(e) => {
                    if (e.key === ' ' || e.key === 'Enter') {
                      e.preventDefault();
                      setHoldingCompare(true);
                    }
                  }}
                  onKeyUp={() => setHoldingCompare(false)}
                >
                  {holdingCompare ? 'Showing YOUR throw (amber)' : 'Hold to compare with your throw'}
                </button>
                <div className="coach-inline-form">
                  <select aria-label="Save side" value={saveSide} onChange={(e) => setSaveSide(e.target.value)}>
                    <option value="attack">Attack</option>
                    <option value="defense">Defense</option>
                  </select>
                  <button
                    type="button"
                    className="coach-btn"
                    disabled={savingPlaybook}
                    onClick={handleSaveToPlaybook}
                  >
                    {savingPlaybook ? 'Saving…' : 'Save to Playbook'}
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                className="coach-btn coach-btn-accent"
                disabled={loadingImprove}
                onClick={handleFindBetter}
              >
                {loadingImprove ? 'Searching angles…' : 'Find Better Throw First'}
              </button>
            )}
          </div>
        )}

        {message && <p className="coach-meta">{message}</p>}
        {error && <p className="coach-error">{error}</p>}
      </div>
    </div>
  );
}
