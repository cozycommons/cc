import React from 'react';
import {
  ATTACHMENTS,
  CALLSIGN_EMBLEMS,
  CALLSIGN_TITLES,
  DEFAULT_CLASSES,
  EQUIPMENT_OPTIONS,
  KILLSTREAKS,
  PERK_TIERS,
  PRIMARY_WEAPONS,
  SECONDARIES,
  SECONDARY_CLASSES,
  computeWeaponStats,
  formatTaggedName,
  getAttachmentSpec,
  getCallsignTitle,
  getPrimaryWeaponSpec,
  sanitizeClanTag,
  sortedKillstreaks,
} from './mw2Loadout.js';
import { playTick } from './mw2Sfx.js';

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

export function Mw2WeaponSilhouette({ weaponClass, className = 'mw2-weapon-svg' }) {
  if (weaponClass === 'Sniper Rifle') {
    return (
      <svg viewBox="0 0 220 68" className={className} aria-hidden="true" fill="currentColor">
        <rect x="64" y="13" width="48" height="7" rx="1.5" />
        <rect x="74" y="20" width="4" height="5" />
        <rect x="98" y="20" width="4" height="5" />
        <path d="M12 30h34l8-5h76l6 3h70v4h-68l-6 4h-22l4 14h-10l-4-14H82l-5 15H66l5-15H54l-8 7H14l-2-13z" />
        <path d="M148 36l14 18h-5l-12-16zM156 36l-8 18h-5l9-18z" opacity="0.82" />
        <rect x="206" y="27" width="8" height="6" rx="1" />
      </svg>
    );
  }
  if (weaponClass === 'SMG') {
    return (
      <svg viewBox="0 0 220 68" className={className} aria-hidden="true" fill="currentColor">
        <rect x="74" y="18" width="22" height="5" rx="1" />
        <path d="M36 28h26l6-4h82l6 4h28v5h-28l-6 4h-22l2 20h-11l-3-20H92l-6 17H74l6-17H66l-10 8H36v-17z" />
        <rect x="184" y="27" width="12" height="7" rx="1" opacity="0.88" />
        <rect x="42" y="32" width="14" height="6" fill="#070c0b" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 220 68" className={className} aria-hidden="true" fill="currentColor">
      <rect x="66" y="17" width="32" height="6" rx="1" />
      <path d="M18 27h34l8-4h86l6 4h48v4h-46l-6 4h-24l6 18h-12l-6-18H84l-6 16H66l6-16H56l-10 8H18v-16z" />
      <rect x="198" y="26" width="10" height="6" rx="1" />
      <rect x="128" y="28" width="24" height="3" fill="#070c0b" opacity="0.7" />
    </svg>
  );
}

export function Mw2KillstreakIcon({ id, className = 'mw2-streak-svg' }) {
  switch (id) {
    case 'uav':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="none">
          <circle cx="14" cy="14" r="10" stroke="currentColor" strokeWidth="1.8" opacity="0.65" />
          <circle cx="14" cy="14" r="5.5" stroke="currentColor" strokeWidth="1.6" opacity="0.85" />
          <path d="M14 14L21 7" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          <circle cx="14" cy="14" r="2" fill="currentColor" />
        </svg>
      );
    case 'care_package':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="none">
          <path d="M5 11a9 9 0 0 1 18 0z" fill="currentColor" opacity="0.85" />
          <path d="M7 11l4 6M21 11l-4 6M14 11v6" stroke="currentColor" strokeWidth="1.5" />
          <rect x="8.5" y="17" width="11" height="8" rx="1" stroke="currentColor" strokeWidth="1.8" fill="currentColor" fillOpacity="0.22" />
          <path d="M14 17v8M8.5 21h11" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case 'predator':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="currentColor">
          <path d="M22 6l-3 9-7 7-3-3 7-7 6-6z" />
          <path d="M9 14l-4 1 3 3zM14 19l-1 4-3-3zM5 23l3-3 2 2-5 1z" opacity="0.85" />
        </svg>
      );
    case 'airstrike':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="currentColor">
          <path d="M10 4l2.5 7 5.5 3v2l-5.5-1.2-1 5.2 2.2 1.8V23L10 21.8 6.3 23v-1.2l2.2-1.8-1-5.2L2 16v-2l5.5-3L10 4z" />
          <path d="M20 7l1.8 5 4.2 2v1.6l-4.2-.9-.7 3.8 1.6 1.3v1L20 20l-2.7.8v-1l1.6-1.3-.7-3.8-3.2.7v-1.6l3.2-1.8L20 7z" opacity="0.78" />
        </svg>
      );
    case 'harrier':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="currentColor">
          <path d="M14 3l2.6 8.5 8.4 4.2v2.4l-8.4-1.8-1 5.2 3.2 2.2V25L14 23.6 9.2 25v-1.3l3.2-2.2-1-5.2L3 18.1v-2.4l8.4-4.2L14 3z" />
        </svg>
      );
    case 'airdrop':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="none">
          <path d="M6 10a8 8 0 0 1 16 0z" fill="currentColor" opacity="0.75" />
          <rect x="4" y="16" width="6.5" height="6.5" stroke="currentColor" strokeWidth="1.6" fill="currentColor" fillOpacity="0.25" />
          <rect x="10.8" y="18" width="6.5" height="6.5" stroke="currentColor" strokeWidth="1.6" fill="currentColor" fillOpacity="0.35" />
          <rect x="17.5" y="16" width="6.5" height="6.5" stroke="currentColor" strokeWidth="1.6" fill="currentColor" fillOpacity="0.25" />
        </svg>
      );
    case 'pavelow':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="currentColor">
          <rect x="3" y="6" width="22" height="2.2" />
          <rect x="12.8" y="8" width="2.4" height="3.2" />
          <path d="M8 11h11c3.4 0 6 2 6 4.8 0 2-1.4 3.4-4 3.4H11.5L5 16.5H2.5v-2.6h2.8l1.7 1.1L8 11z" />
          <rect x="9" y="21" width="12" height="2" />
        </svg>
      );
    case 'chopper':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="currentColor">
          <rect x="4" y="5.5" width="20" height="2" />
          <path d="M10 10h9.5l5.5 4.2-2.2 3.3h-9.8L6 15.2H3v-2.4h3.5L10 10z" />
          <path d="M16 17.5l6 4.5M12 19.5h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'ac130':
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="currentColor">
          <path d="M13 3h2v8l10 2.5v2.4L15 14.5v6l4 2.5v1.8L14 23.4 9 24.8V23l4-2.5v-6L3 15.9v-2.4L13 11V3z" />
          <circle cx="8" cy="11.2" r="1.2" />
          <circle cx="20" cy="11.2" r="1.2" />
        </svg>
      );
    case 'nuke':
    default:
      return (
        <svg viewBox="0 0 28 28" className={className} aria-hidden="true" fill="currentColor">
          <circle cx="14" cy="14" r="2.4" />
          <path d="M11.8 10.2L7.7 3.2A12 12 0 0 0 2 14h7.8a4.2 4.2 0 0 1 2-3.8z" />
          <path d="M16.2 10.2l4.1-7A12 12 0 0 1 26 14h-7.8a4.2 4.2 0 0 0-2-3.8z" />
          <path d="M14 18.2a4.2 4.2 0 0 1-2.1-.6l-4.1 7a12 12 0 0 0 12.4 0l-4.1-7a4.2 4.2 0 0 1-2.1.6z" />
        </svg>
      );
  }
}

export function Mw2CallsignCard({ callsign, playerName, size = 'md' }) {
  const title = getCallsignTitle(callsign?.titleId);
  const displayName = formatTaggedName(playerName || 'Operator', callsign?.clanTag);
  return (
    <div
      className={`mw2-callsign-card mw2-card-theme-${title.id} ${size === 'lg' ? 'mw2-callsign-card-lg' : ''}`}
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
  const weaponSpec = getPrimaryWeaponSpec(current.primary);
  const attachmentSpec = getAttachmentSpec(current.attachment);
  const statRows = computeWeaponStats(current.primary, current.attachment);

  const update = (patch) => {
    playTick();
    onUpdateClass(activeIndex, patch);
  };

  return (
    <section className="mw2-glass-panel" aria-label="Create a Class">
      <div className="mw2-panel-head">
        <div>
          <p className="mw2-panel-kicker">Gunsmith Loadout Board</p>
          <h2>Create a Class</h2>
        </div>
        <button
          type="button"
          className="halo-btn"
          onClick={() => {
            playTick();
            onResetClass(activeIndex);
          }}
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
              onClick={() => {
                playTick();
                onSelectClass(idx);
              }}
            >
              <span className="mw2-class-slot-num">Class {idx + 1}</span>
              <strong className="mw2-class-slot-name">{cls.name.trim() || `Class ${idx + 1}`}</strong>
              <span className="mw2-class-slot-sub">{cls.primary} · {cls.attachment}</span>
            </button>
          ))}
        </div>

        <div className="mw2-class-editor">
          <div className="mw2-blueprint-card" aria-label="Primary weapon blueprint and live stats">
            <div className="mw2-blueprint-visual">
              <div className="mw2-blueprint-header">
                <div className="mw2-blueprint-title-group">
                  <span className="mw2-blueprint-class-badge">{weaponSpec.weaponClass}</span>
                  <strong className="mw2-blueprint-weapon-name">{current.primary}</strong>
                </div>
                <span className="mw2-blueprint-attach-badge">
                  {current.attachment}
                  {attachmentSpec.summary ? ` · ${attachmentSpec.summary}` : ''}
                </span>
              </div>
              <div className="mw2-blueprint-stage">
                <Mw2WeaponSilhouette weaponClass={weaponSpec.weaponClass} />
              </div>
              <div className="mw2-blueprint-loadout-foot">
                <span>Class {activeIndex + 1} · {current.name.trim() || `Class ${activeIndex + 1}`}</span>
                <span>{current.secondary} · {current.equipment}</span>
              </div>
            </div>

            <div className="mw2-stat-board" role="list" aria-label="Primary weapon stats">
              {statRows.map((row) => {
                const baseWidth = row.delta < 0 ? row.total : row.base;
                const deltaWidth = Math.abs(row.delta);
                return (
                  <div
                    key={row.key}
                    role="listitem"
                    className="mw2-stat-row"
                    data-stat={row.key}
                    data-base={row.base}
                    data-delta={row.delta}
                    data-total={row.total}
                  >
                    <span className="mw2-stat-label">{row.label}</span>
                    <span className="mw2-stat-track" aria-hidden="true">
                      <span className="mw2-stat-base" style={{ width: `${baseWidth}%` }} />
                      {row.delta > 0 && (
                        <span
                          className="mw2-stat-delta mw2-stat-delta-pos"
                          style={{ left: `${baseWidth}%`, width: `${deltaWidth}%` }}
                        />
                      )}
                      {row.delta < 0 && (
                        <span
                          className="mw2-stat-delta mw2-stat-delta-neg"
                          style={{ left: `${row.total}%`, width: `${deltaWidth}%` }}
                        />
                      )}
                    </span>
                    <span className="mw2-stat-val">
                      {row.total}
                      {row.delta !== 0 && (
                        <em className={row.delta > 0 ? 'mw2-delta-pos' : 'mw2-delta-neg'}>
                          {row.delta > 0 ? `+${row.delta}` : row.delta}
                        </em>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <label className="mw2-field mw2-field-wide">
            <span>Class Name</span>
            <input
              type="text"
              className="halo-select"
              maxLength={18}
              value={current.name}
              onChange={(e) => onUpdateClass(activeIndex, { name: e.target.value })}
            />
          </label>

          <div className="mw2-gunsmith-section">
            <span className="mw2-gunsmith-label">Primary Weapon</span>
            <div className="mw2-chip-grid mw2-chip-grid-primary" role="group" aria-label="Primary Weapon">
              {PRIMARY_WEAPONS.map((weapon) => {
                const spec = getPrimaryWeaponSpec(weapon);
                return (
                  <button
                    key={weapon}
                    type="button"
                    className="mw2-chip"
                    aria-pressed={current.primary === weapon}
                    onClick={() => update({ primary: weapon })}
                  >
                    <strong className="mw2-chip-name">{weapon}</strong>
                    <span className="mw2-chip-sub">{spec.shortClass}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mw2-gunsmith-section">
            <span className="mw2-gunsmith-label">Attachment</span>
            <div className="mw2-chip-grid mw2-chip-grid-attach" role="group" aria-label="Attachment">
              {ATTACHMENTS.map((attach) => {
                const spec = getAttachmentSpec(attach);
                return (
                  <button
                    key={attach}
                    type="button"
                    className="mw2-chip"
                    aria-pressed={current.attachment === attach}
                    onClick={() => update({ attachment: attach })}
                  >
                    <strong className="mw2-chip-name">{attach}</strong>
                    <span className="mw2-chip-sub">{spec.summary}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mw2-gunsmith-split">
            <div className="mw2-gunsmith-section">
              <span className="mw2-gunsmith-label">Secondary</span>
              <div className="mw2-chip-grid" role="group" aria-label="Secondary">
                {SECONDARIES.map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    className="mw2-chip"
                    aria-pressed={current.secondary === sec}
                    onClick={() => update({ secondary: sec })}
                  >
                    <strong className="mw2-chip-name">{sec}</strong>
                    <span className="mw2-chip-sub">{SECONDARY_CLASSES[sec] || 'Sidearm'}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="mw2-gunsmith-section">
              <span className="mw2-gunsmith-label">Equipment</span>
              <div className="mw2-chip-grid mw2-chip-grid-equip" role="group" aria-label="Equipment">
                {EQUIPMENT_OPTIONS.map((equip) => (
                  <button
                    key={equip}
                    type="button"
                    className="mw2-chip"
                    aria-pressed={current.equipment === equip}
                    onClick={() => update({ equipment: equip })}
                  >
                    <strong className="mw2-chip-name">{equip}</strong>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="mw2-perks-board">
            {PERK_TIERS.map((tier) => (
              <div key={tier.field} className={`mw2-perk-column mw2-perk-tier-${tier.tier}`}>
                <span className="mw2-perk-tier-head">
                  <i className="mw2-perk-dot" aria-hidden="true" />
                  {tier.slotLabel}
                </span>
                <div className="mw2-perk-list" role="group" aria-label={tier.slotLabel}>
                  {tier.options.map((perk) => (
                    <button
                      key={perk.id}
                      type="button"
                      className={`mw2-perk-card mw2-perk-tier-${tier.tier}`}
                      aria-pressed={current[tier.field] === perk.id}
                      onClick={() => update({ [tier.field]: perk.id })}
                    >
                      <strong className="mw2-perk-name">{perk.id}</strong>
                      <span className="mw2-perk-desc">{perk.desc}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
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

      <div className="mw2-streak-timeline" aria-label="Equipped killstreaks">
        {[0, 1, 2].map((slot) => {
          const item = equipped[slot];
          const nextItem = equipped[slot + 1];
          return (
            <React.Fragment key={slot}>
              <div className={`mw2-equipped-slot ${item ? 'is-filled' : ''}`}>
                {item ? (
                  <>
                    <span className="mw2-streak-kills">{item.kills}</span>
                    <span className="mw2-streak-slot-icon" aria-hidden="true">
                      <Mw2KillstreakIcon id={item.id} />
                    </span>
                    <div className="mw2-equipped-info">
                      <strong>{item.label}</strong>
                      <span>{item.kills} Kill Streak</span>
                    </div>
                  </>
                ) : (
                  <span className="mw2-equipped-empty">Open Slot {slot + 1}</span>
                )}
              </div>
              {slot < 2 && (
                <span
                  className={`mw2-streak-connector ${item && nextItem ? 'is-lit' : ''}`}
                  aria-hidden="true"
                />
              )}
            </React.Fragment>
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
              onClick={() => {
                playTick();
                onToggle(streak.id);
              }}
            >
              <span className="mw2-streak-kills">{streak.kills}</span>
              <span className="mw2-streak-icon-box" aria-hidden="true">
                <Mw2KillstreakIcon id={streak.id} />
              </span>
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
                  onClick={() => {
                    playTick();
                    onChange({ clanTag: '' });
                  }}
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
              className={`mw2-title-option mw2-card-theme-${title.id}`}
              data-theme={title.theme}
              aria-pressed={callsign.titleId === title.id}
              onClick={() => {
                playTick();
                onChange({ titleId: title.id });
              }}
            >
              <span className="mw2-title-scrim">{title.label}</span>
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
              onClick={() => {
                playTick();
                onChange({ emblemId: emblem.id });
              }}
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
