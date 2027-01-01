import React, { useState } from 'react';
import { canPrestige, rankOf } from '../../../backend/arcade/bo1_web/progress.mjs';

const COPIES_PATH = 'web-profiles/bo1-before-prestige';
const SAVE_FILE = 'save/progress.bin';

// The copy is read back before anything is reset, so a rank can always be put back.
export async function keepCopy(request, files, prestige) {
  const name = `save/prestige-${prestige}.bin`;
  const kept = await request(COPIES_PATH);
  await request(COPIES_PATH, 'PUT', { base_rev: kept.rev, files: { ...kept.files, [name]: files[SAVE_FILE] } });
  const stored = await request(COPIES_PATH);
  if (!files[SAVE_FILE] || stored.files?.[name] !== files[SAVE_FILE]) throw new Error('Your rank could not be copied first, so nothing was reset. Try again.');
}

function formatBackupLabel(backup) {
  const summary = backup.summary;
  const rank = summary
    ? (summary.prestige ? `Prestige ${summary.prestige}, level ${summary.level}` : `Level ${summary.level}`)
    : `Revision ${backup.rev}`;
  if (!backup.updated_at) return rank;
  const date = new Date(backup.updated_at * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${rank} · ${date} UTC`;
}

export default function Bo1Prestige({ bytes, backups = [], disabled, onEnter, onRestore }) {
  const [asking, setAsking] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [chosenSlot, setChosenSlot] = useState('');
  const showPrestige = Boolean(bytes && canPrestige(bytes));
  const showRestore = Boolean(onRestore && backups.length > 0);
  if (!showPrestige && !showRestore) return null;
  const next = showPrestige ? rankOf(bytes).prestige + 1 : 0;
  const selectedSlot = backups.some((b) => b.slot === chosenSlot) ? chosenSlot : (backups[0]?.slot || '');

  const confirmRestore = async () => {
    if (!selectedSlot) return;
    await onRestore(selectedSlot);
    setRestoring(false);
  };

  return (
    <>
      {showPrestige && !asking && (
        <button type="button" className="halo-btn halo-btn-gold cod-prestige-open" disabled={disabled} onClick={() => setAsking(true)}>
          Enter Prestige {next}
        </button>
      )}
      {showPrestige && asking && (
        <div className="halo-card cod-prestige" role="group" aria-label={`Enter Prestige ${next}`}>
          <h2>Do it all again?</h2>
          <p>You go back to level 1 with the Prestige {next} icon beside your name. You cannot undo this yourself.</p>
          <dl>
            <dt>Starts over</dt>
            <dd>Level and XP, CoD Points, your classes and killstreaks, weapon challenges, and everything you bought: weapons, attachments, perks, camos and face paint</dd>
            <dt>Stays</dt>
            <dd>Kills, deaths, wins, losses and score</dd>
          </dl>
          <p>A copy of your rank is kept first. If that fails, nothing is reset.</p>
          <div className="halo-lobby-actions">
            <button type="button" className="halo-btn halo-btn-primary" data-agent-confirm disabled={disabled} onClick={onEnter}>Enter Prestige {next}</button>
            <button type="button" className="halo-btn" disabled={disabled} onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </div>
      )}
      {showRestore && !restoring && (
        <div className="halo-lobby-actions">
          <button type="button" className="halo-btn" disabled={disabled} onClick={() => setRestoring(true)}>
            Restore backup
          </button>
        </div>
      )}
      {showRestore && restoring && (
        <div className="halo-card cod-prestige" role="group" aria-label="Restore an earlier rank">
          <h2>Restore an earlier rank?</h2>
          <p>Replaces your current Multiplayer rank and classes with a daily backup snapshot. Your current save is backed up first.</p>
          <label className="cod-pick">
            <span>Daily backup</span>
            <select className="halo-select" aria-label="Daily backup" value={selectedSlot} disabled={disabled} onChange={(e) => setChosenSlot(e.target.value)}>
              {backups.map((backup) => (
                <option key={backup.slot} value={backup.slot}>{formatBackupLabel(backup)}</option>
              ))}
            </select>
          </label>
          <div className="halo-lobby-actions">
            <button type="button" className="halo-btn halo-btn-primary" data-agent-confirm disabled={disabled || !selectedSlot} onClick={confirmRestore}>
              Restore selected rank
            </button>
            <button type="button" className="halo-btn" disabled={disabled} onClick={() => setRestoring(false)}>Cancel</button>
          </div>
        </div>
      )}
    </>
  );
}
