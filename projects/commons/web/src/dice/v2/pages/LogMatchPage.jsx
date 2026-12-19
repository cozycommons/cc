import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { diceV2Api, useDiceQuery } from '../client.js';
import PlayerPickerSheet from '../components/PlayerPickerSheet.jsx';
import {
  ErrorBanner,
  PlayerAvatar,
  SegmentedControl,
} from '../components/Primitives.jsx';

export default function LogMatchPage({ auth }) {
  const navigate = useNavigate();
  const [format, setFormat] = useState('2v2');
  const [ranked, setRanked] = useState(true);
  const [players, setPlayers] = useState(['', '', '', '']);
  const [team1Score, setTeam1Score] = useState('5');
  const [team2Score, setTeam2Score] = useState('3');
  const [pickerSlot, setPickerSlot] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const profilesQuery = useDiceQuery(
    'profiles',
    'picker-all',
    ({ signal }) => diceV2Api.searchProfiles('', 500, { signal }),
  );

  const profiles = profilesQuery.data || [];
  const profileById = Object.fromEntries(profiles.map((p) => [p.user_id, p]));
  const activeSlots = format === '2v2'
    ? [
        { idx: 0, label: 'Team 1 — Player 1', color: 'var(--dice-sky)' },
        { idx: 1, label: 'Team 1 — Player 2', color: 'var(--dice-sky)' },
        { idx: 2, label: 'Team 2 — Player 1', color: 'var(--dice-clay)' },
        { idx: 3, label: 'Team 2 — Player 2', color: 'var(--dice-clay)' },
      ]
    : [
        { idx: 0, label: 'Player 1', color: 'var(--dice-sky)' },
        { idx: 2, label: 'Player 2', color: 'var(--dice-clay)' },
      ];

  const pickedIds = activeSlots.map((s) => players[s.idx]);
  const s1 = parseInt(team1Score, 10);
  const s2 = parseInt(team2Score, 10);
  const validScores = Number.isInteger(s1) && Number.isInteger(s2) && s1 >= 0 && s2 >= 0 && s1 !== s2;
  const validPlayers = pickedIds.every(Boolean) && new Set(pickedIds).size === pickedIds.length;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!auth.token) {
      auth.signIn();
      return;
    }
    if (!validPlayers || !validScores || saving) return;
    setSaving(true);
    setError('');
    try {
      const payloadPlayers = format === '2v2'
        ? [
            { user_id: players[0], team: 1, sinks: 0, self_sinks: 0 },
            { user_id: players[1], team: 1, sinks: 0, self_sinks: 0 },
            { user_id: players[2], team: 2, sinks: 0, self_sinks: 0 },
            { user_id: players[3], team: 2, sinks: 0, self_sinks: 0 },
          ]
        : [
            { user_id: players[0], team: 1, sinks: 0, self_sinks: 0 },
            { user_id: players[2], team: 2, sinks: 0, self_sinks: 0 },
          ];
      const idempotencyKey = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `log-${Date.now()}`;
      const created = await diceV2Api.createGame(
        auth.token,
        {
          ranked,
          team1_score: s1,
          team2_score: s2,
          players: payloadPlayers,
        },
        idempotencyKey,
      );
      navigate(`/dice/game/${created.id}`, { replace: true });
    } catch (err) {
      // Preserve real server error detail instead of swallowing into generic text.
      setError(err.message || 'Could not save match.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <p className="dice-v2-label">Manual entry</p>
        <h1 className="dice-v2-display text-3xl mt-0.5">Log Match</h1>
      </div>

      <form className="dice-v2-card p-5 space-y-5" onSubmit={handleSubmit}>
        <SegmentedControl
          ariaLabel="Match format"
          role="radiogroup"
          value={format}
          onChange={setFormat}
          options={[
            { value: '2v2', label: '2v2 Doubles' },
            { value: '1v1', label: '1v1 Singles' },
          ]}
        />

        <div className="space-y-2">
          <span className="dice-v2-label block">Players</span>
          {activeSlots.map((slot) => {
            const selected = profileById[players[slot.idx]];
            return (
              <button
                key={slot.idx}
                type="button"
                onClick={() => setPickerSlot(slot.idx)}
                className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl text-left"
                style={{
                  minHeight: 50,
                  background: 'var(--dice-bg)',
                  border: '1px solid var(--dice-border)',
                }}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: slot.color }} />
                  {selected ? (
                    <>
                      <PlayerAvatar name={selected.display_name} url={selected.avatar_url} size={28} />
                      <span className="font-semibold text-sm truncate">{selected.display_name}</span>
                    </>
                  ) : (
                    <span className="text-sm" style={{ color: 'var(--dice-ink-muted)' }}>
                      {slot.label}
                    </span>
                  )}
                </span>
                <span className="dice-v2-label shrink-0">{selected ? 'Change' : 'Pick'}</span>
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="dice-v2-label block">Team 1 Score</span>
            <input
              type="number"
              inputMode="numeric"
              min="0"
              className="dice-v2-input dice-v2-mono text-center text-2xl font-bold"
              value={team1Score}
              onChange={(e) => setTeam1Score(e.target.value)}
            />
          </label>
          <label className="space-y-1">
            <span className="dice-v2-label block">Team 2 Score</span>
            <input
              type="number"
              inputMode="numeric"
              min="0"
              className="dice-v2-input dice-v2-mono text-center text-2xl font-bold"
              value={team2Score}
              onChange={(e) => setTeam2Score(e.target.value)}
            />
          </label>
        </div>

        <SegmentedControl
          ariaLabel="Match type"
          role="radiogroup"
          value={ranked ? 'ranked' : 'unranked'}
          onChange={(val) => setRanked(val === 'ranked')}
          options={[
            { value: 'ranked', label: 'Ranked (Elo)' },
            { value: 'unranked', label: 'Unranked' },
          ]}
        />

        {error && <ErrorBanner error={error} title="Could not save match" />}

        <button
          type="submit"
          disabled={!validPlayers || !validScores || saving}
          className="dice-v2-btn dice-v2-btn-primary w-full"
          style={{ minHeight: 50 }}
        >
          {saving ? 'Saving…' : 'Save Match'}
        </button>
      </form>

      <PlayerPickerSheet
        open={pickerSlot !== null}
        onClose={() => setPickerSlot(null)}
        title={activeSlots.find((s) => s.idx === pickerSlot)?.label || 'Pick player'}
        profiles={profiles}
        selectedId={pickerSlot !== null ? players[pickerSlot] : ''}
        disabledIds={pickedIds.filter((id) => id && id !== (pickerSlot !== null ? players[pickerSlot] : ''))}
        onSelect={(uid) => {
          if (pickerSlot === null) return;
          setPlayers((prev) => prev.map((val, idx) => (idx === pickerSlot ? uid : val)));
        }}
      />
    </div>
  );
}
