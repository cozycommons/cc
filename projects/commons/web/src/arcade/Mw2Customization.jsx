import React from 'react';
import {
  ATTACHMENTS,
  CALLSIGN_EMBLEMS,
  CALLSIGN_TITLES,
  DEFAULT_CLASSES,
  EQUIPMENT_OPTIONS,
  KILLSTREAKS,
  PERK_1_OPTIONS,
  PERK_2_OPTIONS,
  PERK_3_OPTIONS,
  PRIMARY_WEAPONS,
  SECONDARIES,
  formatTaggedName,
  getCallsignTitle,
  sanitizeClanTag,
  sortedKillstreaks,
} from './mw2Loadout.js';

export function Mw2Emblem({ id, className = 'mw2-emblem-svg' }) {
  switch (id) {
    case 'crosshair':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="none">
          <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2.2" />
          <circle cx="16" cy="16" r="3" fill="currentColor" />
          <path d="M16 2v6M16 24v6M2 16h6M24 16h6" stroke="currentColor" strokeWidth="2.2" strokeLinecap="square" />
        </svg>
      );
    case 'wings':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M16 9l3.2 5.5L16 25l-3.2-10.5L16 9z" />
          <path d="M12.5 12L2 8.5l2.5 4.2 5.5 1.8-6.2.8 2 3.2 6.8-.5-3.2 2.7 3.8.5 1-6.5-1.7-2.7z" />
          <path d="M19.5 12L30 8.5l-2.5 4.2-5.5 1.8 6.2.8-2 3.2-6.8-.5 3.2 2.7-3.8.5-1-6.5 1.7-2.7z" />
        </svg>
      );
    case 'star':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M16 2.5l3.9 8.2 9 1.2-6.6 6.2 1.7 9-8-4.4-8 4.4 1.7-9-6.6-6.2 9-1.2L16 2.5z" />
        </svg>
      );
    case 'shield':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="none">
          <path d="M16 3l10 4v8.2c0 6.5-4.3 11.4-10 13.8-5.7-2.4-10-7.3-10-13.8V7l10-4z" stroke="currentColor" strokeWidth="2.2" fill="currentColor" fillOpacity="0.18" />
          <path d="M16 8.5l5 2.5v4.5c0 3.3-2.1 5.9-5 7.4-2.9-1.5-5-4.1-5-7.4V11l5-2.5z" fill="currentColor" />
        </svg>
      );
    case 'radiation':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <circle cx="16" cy="16" r="2.8" />
          <path d="M13.5 11.6L8.8 3.6A14 14 0 0 0 2 16h9.2a4.8 4.8 0 0 1 2.3-4.4z" />
          <path d="M18.5 11.6l4.7-8A14 14 0 0 1 30 16h-9.2a4.8 4.8 0 0 0-2.3-4.4z" />
          <path d="M16 20.8a4.8 4.8 0 0 1-2.5-.7l-4.7 8a14 14 0 0 0 14.4 0l-4.7-8a4.8 4.8 0 0 1-2.5.7z" />
        </svg>
      );
    case 'helicopter':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <rect x="4" y="6" width="24" height="2.4" />
          <rect x="14.7" y="8" width="2.6" height="4" />
          <path d="M9 12h11c4.2 0 7 2.4 7 5.6 0 2.1-1.6 3.9-4.5 3.9H13.5L6 18.5H3.5l-1-3h3l1.5 1.3L9 12z" />
          <path d="M11 23.8h13v2H11zM14 21.5h2v2.5h-2zm6 0h2v2.5h-2z" />
        </svg>
      );
    case 'lightning':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M18.6 2L6.5 17.8h8.1L12.4 30 25.5 13.8h-8.2L18.6 2z" />
        </svg>
      );
    case 'skull':
    default:
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M16 3C9.6 3 5 7.5 5 13.4c0 3.7 1.9 6.6 4.5 8.1V26h3v-2.2h2V26h3v-2.2h2V26h3v-4.5c2.6-1.5 4.5-4.4 4.5-8.1C27 7.5 22.4 3 16 3zm-4.5 13.2a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5zm4.5 3.4l-1.8-2.6h3.6L16 19.6zm4.5-3.4a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z" />
        </svg>
      );
  }
}

export function Mw2CallsignCard({ callsign, playerName, size = 'md' }) {
  const title = getCallsignTitle(callsign?.titleId);
  const displayName = formatTaggedName(playerName || 'Operator', callsign?.clanTag);
  return (
    <div
      className={`mw2-callsign-card ${size === 'lg' ? 'mw2-callsign-card-lg' : ''}`}
      data-theme={title.theme}
    >
      <div className="mw2-emblem-box" aria-hidden="true">
        <Mw2Emblem id={callsign?.emblemId} />
      </div>
      <div className="mw2-callsign-meta">
        <span className="mw2-callsign-title">{title.label}</span>
        <span className="mw2-callsign-player">{displayName}</span>
      </div>
    </div>
  );
}

export function CreateAClassPanel({
  classes,
  activeIndex,
  onSelectClass,
  onUpdateClass,
  onResetClass,
}) {
  const current = classes[activeIndex] || DEFAULT_CLASSES[0];
  const update = (patch) => onUpdateClass(activeIndex, patch);

  return (
    <section className="mw2-glass-panel" aria-label="Create a Class">
      <div className="mw2-panel-head">
        <div>
          <p className="mw2-panel-kicker">Custom Loadouts</p>
          <h2>Create a Class</h2>
        </div>
        <button
          type="button"
          className="halo-btn"
          onClick={() => onResetClass(activeIndex)}
        >
          Reset slot
        </button>
      </div>

      <div className="mw2-class-layout">
        <div className="mw2-class-slots" role="group" aria-label="Custom class slots">
          {classes.map((cls, idx) => (
            <button
              key={idx}
              type="button"
              className="mw2-class-slot"
              aria-pressed={idx === activeIndex}
              onClick={() => onSelectClass(idx)}
            >
              <span className="mw2-class-slot-num">Class {idx + 1}</span>
              <strong className="mw2-class-slot-name">{cls.name.trim() || `Class ${idx + 1}`}</strong>
              <span className="mw2-class-slot-sub">{cls.primary} · {cls.attachment}</span>
            </button>
          ))}
        </div>

        <div className="mw2-class-editor">
          <div className="mw2-class-summary-strip">
            <strong>Class {activeIndex + 1} · {current.name.trim() || `Class ${activeIndex + 1}`}</strong>
            <span>
              {current.primary} ({current.attachment}) · {current.secondary} · {current.equipment}
            </span>
          </div>

          <div className="mw2-class-fields">
            <label className="mw2-field mw2-field-wide">
              <span>Class Name</span>
              <input
                type="text"
                className="halo-select"
                maxLength={18}
                value={current.name}
                onChange={(e) => update({ name: e.target.value })}
              />
            </label>

            <label className="mw2-field">
              <span>Primary Weapon</span>
              <select
                className="halo-select"
                value={current.primary}
                onChange={(e) => update({ primary: e.target.value })}
              >
                {PRIMARY_WEAPONS.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
              </select>
            </label>

            <label className="mw2-field">
              <span>Attachment</span>
              <select
                className="halo-select"
                value={current.attachment}
                onChange={(e) => update({ attachment: e.target.value })}
              >
                {ATTACHMENTS.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
              </select>
            </label>

            <label className="mw2-field">
              <span>Secondary</span>
              <select
                className="halo-select"
                value={current.secondary}
                onChange={(e) => update({ secondary: e.target.value })}
              >
                {SECONDARIES.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
              </select>
            </label>

            <label className="mw2-field">
              <span>Equipment</span>
              <select
                className="halo-select"
                value={current.equipment}
                onChange={(e) => update({ equipment: e.target.value })}
              >
                {EQUIPMENT_OPTIONS.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
              </select>
            </label>

            <label className="mw2-field">
              <span>Perk 1</span>
              <select
                className="halo-select"
                value={current.perk1}
                onChange={(e) => update({ perk1: e.target.value })}
              >
                {PERK_1_OPTIONS.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
              </select>
            </label>

            <label className="mw2-field">
              <span>Perk 2</span>
              <select
                className="halo-select"
                value={current.perk2}
                onChange={(e) => update({ perk2: e.target.value })}
              >
                {PERK_2_OPTIONS.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
              </select>
            </label>

            <label className="mw2-field">
              <span>Perk 3</span>
              <select
                className="halo-select"
                value={current.perk3}
                onChange={(e) => update({ perk3: e.target.value })}
              >
                {PERK_3_OPTIONS.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
              </select>
            </label>
          </div>
        </div>
      </div>

      <p className="mw2-honest-note">
        Saved in this browser only. Does not change your in-game class or killstreaks.
      </p>
    </section>
  );
}

export function KillstreaksPanel({ selectedIds, onToggle }) {
  const equipped = sortedKillstreaks(selectedIds);
  const selectedSet = new Set(selectedIds);

  return (
    <section className="mw2-glass-panel" aria-label="Killstreaks">
      <div className="mw2-panel-head">
        <div>
          <p className="mw2-panel-kicker">Pick 3 Rewards</p>
          <h2>Killstreaks</h2>
        </div>
        <span className="mw2-count-pill">{equipped.length} / 3 Equipped</span>
      </div>

      <div className="mw2-equipped-bar" aria-label="Equipped killstreaks">
        {[0, 1, 2].map((slot) => {
          const item = equipped[slot];
          return (
            <div key={slot} className={`mw2-equipped-slot ${item ? 'is-filled' : ''}`}>
              {item ? (
                <>
                  <span className="mw2-streak-kills">{item.kills}</span>
                  <div className="mw2-equipped-info">
                    <strong>{item.label}</strong>
                    <span>{item.kills} Kill Streak</span>
                  </div>
                </>
              ) : (
                <span className="mw2-equipped-empty">Open Slot {slot + 1}</span>
              )}
            </div>
          );
        })}
      </div>

      <div className="mw2-streaks-grid" role="group" aria-label="Available killstreaks">
        {KILLSTREAKS.map((streak) => {
          const active = selectedSet.has(streak.id);
          return (
            <button
              key={streak.id}
              type="button"
              className="mw2-streak-card"
              aria-pressed={active}
              onClick={() => onToggle(streak.id)}
            >
              <span className="mw2-streak-kills">{streak.kills}</span>
              <span className="mw2-streak-body">
                <strong className="mw2-streak-name">
                  {streak.label}
                  {active && <span className="mw2-streak-badge">Equipped</span>}
                </strong>
                <span className="mw2-streak-desc">{streak.desc}</span>
              </span>
            </button>
          );
        })}
      </div>

      <p className="mw2-honest-note">
        Saved in this browser only. Does not change your in-game class or killstreaks.
      </p>
    </section>
  );
}

export function CallsignPanel({ callsign, playerName, onChange }) {
  return (
    <section className="mw2-glass-panel" aria-label="Callsign">
      <div className="mw2-panel-head">
        <div>
          <p className="mw2-panel-kicker">Player Identity</p>
          <h2>Callsign &amp; Clan Tag</h2>
        </div>
      </div>

      <div className="mw2-callsign-preview-row">
        <Mw2CallsignCard callsign={callsign} playerName={playerName} size="lg" />
        <div className="mw2-clan-box">
          <label className="mw2-field">
            <span>Clan Tag (up to 4 chars)</span>
            <div className="mw2-clan-input-row">
              <span className="mw2-clan-bracket" aria-hidden="true">[</span>
              <input
                type="text"
                className="halo-select mw2-clan-input"
                aria-label="Clan tag"
                maxLength={4}
                placeholder="COZY"
                value={callsign.clanTag}
                onChange={(e) => onChange({ clanTag: sanitizeClanTag(e.target.value) })}
              />
              <span className="mw2-clan-bracket" aria-hidden="true">]</span>
              {callsign.clanTag && (
                <button
                  type="button"
                  className="halo-btn"
                  onClick={() => onChange({ clanTag: '' })}
                >
                  Clear
                </button>
              )}
            </div>
          </label>
          <p className="mw2-control-help">
            In-game name preview (max 15 chars in-game):{' '}
            <strong>{formatTaggedName(playerName || 'Operator', callsign.clanTag)}</strong>.
          </p>
        </div>
      </div>

      <div className="mw2-callsign-section">
        <h3>Calling Card Title</h3>
        <div className="mw2-titles-grid" role="group" aria-label="Calling card titles">
          {CALLSIGN_TITLES.map((title) => (
            <button
              key={title.id}
              type="button"
              className="mw2-title-option"
              data-theme={title.theme}
              aria-pressed={callsign.titleId === title.id}
              onClick={() => onChange({ titleId: title.id })}
            >
              <span>{title.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="mw2-callsign-section">
        <h3>Tactical Emblem</h3>
        <div className="mw2-emblems-grid" role="group" aria-label="Tactical emblems">
          {CALLSIGN_EMBLEMS.map((emblem) => (
            <button
              key={emblem.id}
              type="button"
              className="mw2-emblem-option"
              aria-pressed={callsign.emblemId === emblem.id}
              onClick={() => onChange({ emblemId: emblem.id })}
            >
              <Mw2Emblem id={emblem.id} className="mw2-emblem-svg" />
              <span>{emblem.label}</span>
            </button>
          ))}
        </div>
      </div>

      <p className="mw2-honest-note">
        Clan tag is sent to the game when you launch (up to 15 characters total). Title and emblem are saved in this browser for your lobby card.
      </p>
    </section>
  );
}
