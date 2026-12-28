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

export default function Bo1Prestige({ bytes, disabled, onEnter }) {
  const [asking, setAsking] = useState(false);
  if (!bytes || !canPrestige(bytes)) return null;
  const next = rankOf(bytes).prestige + 1;
  if (!asking) return <button type="button" className="halo-btn halo-btn-gold cod-prestige-open" disabled={disabled} onClick={() => setAsking(true)}>Enter Prestige {next}</button>;
  return (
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
  );
}
