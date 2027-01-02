import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ATTACHMENTS,
  CALLSIGN_EMBLEMS,
  CALLSIGN_TITLES,
  DEATHSTREAK_OPTIONS,
  DEFAULT_BARRACKS,
  DEFAULT_CLASSES,
  EQUIPMENT_OPTIONS,
  KILLSTREAKS,
  PERK_TIERS,
  PRESTIGE_LEVELS,
  PRIMARY_WEAPONS,
  SECONDARIES,
  SECONDARY_ATTACHMENT_SPECS,
  SECONDARY_CLASSES,
  SPECIAL_GRENADE_OPTIONS,
  WEAPON_CAMOS,
  computeBarracksAccolades,
  computeWeaponStats,
  formatTaggedName,
  getAttachmentSpec,
  getCallsignTitle,
  getPrestigeInfo,
  getPrimaryWeaponSpec,
  getRankTitle,
  getRankXpProgress,
  getSecondaryAttachments,
  getSecondaryWeaponSpec,
  getWeaponCamo,
  isTetrisAvatarEmblem,
  makeTetrisAvatarEmblem,
  sanitizeClanTag,
  sortedKillstreaks,
  tetrisAvatarFilename,
} from './mw2Loadout.js';
import { playEquip, playPrestige, playTick } from './mw2Sfx.js';
import weaponAcr from './assets/mw2-weapon-acr.webp';
import weaponIntervention from './assets/mw2-weapon-intervention.webp';
import weaponUmp45 from './assets/mw2-weapon-ump45.webp';
import weaponScarh from './assets/mw2-weapon-scarh.webp';
import weaponFamas from './assets/mw2-weapon-famas.webp';
import weaponM4a1 from './assets/mw2-weapon-m4a1.webp';
import weaponTar21 from './assets/mw2-weapon-tar21.webp';
import weaponMp5k from './assets/mw2-weapon-mp5k.webp';
import weaponSpas12 from './assets/mw2-weapon-spas12.webp';
import weaponDeagle from './assets/mw2-weapon-deagle.webp';
import weaponG18 from './assets/mw2-weapon-g18.webp';
import weaponM93 from './assets/mw2-weapon-m93.webp';
import weaponAa12 from './assets/mw2-weapon-aa12.webp';
import card1v1Rust from './assets/mw2-card-1v1-rust.webp';
import cardTaskForce from './assets/mw2-card-task-force.webp';
import cardGhostOps from './assets/mw2-card-ghost-ops.webp';
import cardNukeReady from './assets/mw2-card-nuke-ready.webp';
import cardQuickscoper from './assets/mw2-card-quickscoper.webp';
import cardFavelaRunner from './assets/mw2-card-favela-runner.webp';
import cardTerminalVelocity from './assets/mw2-card-terminal-velocity.webp';
import cardSnowPatrol from './assets/mw2-card-snow-patrol.webp';
import cardHeadshots from './assets/mw2-card-headshots.webp';
import cardClutch from './assets/mw2-card-clutch.webp';
import cardAirborne from './assets/mw2-card-airborne.webp';
import cardVeteran from './assets/mw2-card-veteran.webp';
import cardAc130Above from './assets/mw2-card-ac130-above.webp';
import cardIntervention from './assets/mw2-card-intervention.webp';
import cardGhost141 from './assets/mw2-card-ghost-141.webp';
import cardPrestigeMaster from './assets/mw2-card-prestige-master.webp';
import cardAllPro from './assets/mw2-card-all-pro.webp';
import cardTetrisFriends from './assets/mw2-card-tetris-friends.webp';
import cardJointOps from './assets/mw2-card-joint-ops.webp';
import cardBluntTrauma from './assets/mw2-card-blunt-trauma.webp';
import cardGoldDeagle from './assets/mw2-card-gold-deagle.webp';
import cardSpinning10th from './assets/mw2-card-spinning-10th.webp';
import emblemSpinning10th from './assets/mw2-emblem-spinning-10th.webp';
import emblemGhostMask from './assets/mw2-emblem-ghost-mask.webp';
import emblemNukeBadge from './assets/mw2-emblem-nuke-badge.webp';
import emblemGoldDeagle from './assets/mw2-emblem-gold-deagle.webp';
import emblemClaymore from './assets/mw2-emblem-claymore.webp';
import emblemRiotShield from './assets/mw2-emblem-riot-shield.webp';
import emblemC4 from './assets/mw2-emblem-c4.webp';
import emblemHeartbeat from './assets/mw2-emblem-heartbeat.webp';
import emblemSkull from './assets/mw2-emblem-skull.webp';
import emblemCrosshair from './assets/mw2-emblem-crosshair.webp';
import emblemWings from './assets/mw2-emblem-wings.webp';
import emblemStar from './assets/mw2-emblem-star.webp';
import emblemShield from './assets/mw2-emblem-shield.webp';
import emblemRadiation from './assets/mw2-emblem-radiation.webp';
import emblemHelicopter from './assets/mw2-emblem-helicopter.webp';
import emblemLightning from './assets/mw2-emblem-lightning.webp';
import emblemPrestige10 from './assets/mw2-emblem-prestige10.webp';
import emblemAc130 from './assets/mw2-emblem-ac130.webp';
import emblemKnives from './assets/mw2-emblem-knives.webp';
import emblemHarrier from './assets/mw2-emblem-harrier.webp';
import emblemHitmarker from './assets/mw2-emblem-hitmarker.webp';
import emblemJuggernaut from './assets/mw2-emblem-juggernaut.webp';
import emblemThrowingKnife from './assets/mw2-emblem-throwing-knife.webp';
import perkSleightOfHand from './assets/mw2-perk-sleight-of-hand.webp';
import perkMarathon from './assets/mw2-perk-marathon.webp';
import perkScavenger from './assets/mw2-perk-scavenger.webp';
import perkBling from './assets/mw2-perk-bling.webp';
import perkStoppingPower from './assets/mw2-perk-stopping-power.webp';
import perkColdBlooded from './assets/mw2-perk-cold-blooded.webp';
import perkLightweight from './assets/mw2-perk-lightweight.webp';
import perkHardline from './assets/mw2-perk-hardline.webp';
import perkCommando from './assets/mw2-perk-commando.webp';
import perkNinja from './assets/mw2-perk-ninja.webp';
import perkSteadyAim from './assets/mw2-perk-steady-aim.webp';
import perkSitrep from './assets/mw2-perk-sitrep.webp';
import ksUav from './assets/mw2-ks-uav.webp';
import ksCarePackage from './assets/mw2-ks-care-package.webp';
import ksPredator from './assets/mw2-ks-predator.webp';
import ksAirstrike from './assets/mw2-ks-airstrike.webp';
import ksAirdrop from './assets/mw2-ks-airdrop.webp';
import ksPavelow from './assets/mw2-ks-pavelow.webp';

export const PRIMARY_WEAPON_IMAGES = {
  ACR: weaponAcr,
  Intervention: weaponIntervention,
  UMP45: weaponUmp45,
  'SCAR-H': weaponScarh,
  FAMAS: weaponFamas,
  M4A1: weaponM4a1,
  'TAR-21': weaponTar21,
  MP5K: weaponMp5k,
};

export const SECONDARY_WEAPON_IMAGES = {
  'SPAS-12': weaponSpas12,
  'Desert Eagle': weaponDeagle,
  G18: weaponG18,
  'M93 Raffica': weaponM93,
  'AA-12': weaponAa12,
};

export const CALLSIGN_CARD_IMAGES = {
  '1v1-rust': card1v1Rust,
  'task-force': cardTaskForce,
  'ghost-ops': cardGhostOps,
  'nuke-ready': cardNukeReady,
  quickscoper: cardQuickscoper,
  'favela-runner': cardFavelaRunner,
  'terminal-velocity': cardTerminalVelocity,
  'snow-patrol': cardSnowPatrol,
  headshots: cardHeadshots,
  clutch: cardClutch,
  airborne: cardAirborne,
  veteran: cardVeteran,
  'ac130-above': cardAc130Above,
  intervention: cardIntervention,
  'ghost-141': cardGhost141,
  'prestige-master': cardPrestigeMaster,
  'all-pro': cardAllPro,
  'tetris-friends': cardTetrisFriends,
  'joint-ops': cardJointOps,
  'blunt-trauma': cardBluntTrauma,
  'gold-deagle': cardGoldDeagle,
  'spinning-10th': cardSpinning10th,
};

export const CALLSIGN_EMBLEM_IMAGES = {
  'spinning-10th': emblemSpinning10th,
  'ghost-mask': emblemGhostMask,
  'gold-deagle': emblemGoldDeagle,
  claymore: emblemClaymore,
  'riot-shield': emblemRiotShield,
  c4: emblemC4,
  heartbeat: emblemHeartbeat,
  'nuke-badge': emblemNukeBadge,
  skull: emblemSkull,
  crosshair: emblemCrosshair,
  wings: emblemWings,
  star: emblemStar,
  shield: emblemShield,
  radiation: emblemRadiation,
  helicopter: emblemHelicopter,
  lightning: emblemLightning,
  'prestige-skull': emblemPrestige10,
  'ac130-gunship': emblemAc130,
  'crossed-knives': emblemKnives,
  'harrier-jet': emblemHarrier,
  hitmarker: emblemHitmarker,
  juggernaut: emblemJuggernaut,
  'throwing-knife': emblemThrowingKnife,
};

export const PERK_IMAGES = {
  'Sleight of Hand': perkSleightOfHand,
  Marathon: perkMarathon,
  Scavenger: perkScavenger,
  Bling: perkBling,
  'Stopping Power': perkStoppingPower,
  'Cold-Blooded': perkColdBlooded,
  Lightweight: perkLightweight,
  Hardline: perkHardline,
  Commando: perkCommando,
  Ninja: perkNinja,
  'Steady Aim': perkSteadyAim,
  SitRep: perkSitrep,
};

export const KILLSTREAK_IMAGES = {
  uav: ksUav,
  care_package: ksCarePackage,
  predator: ksPredator,
  airstrike: ksAirstrike,
  harrier: emblemHarrier,
  airdrop: ksAirdrop,
  pavelow: ksPavelow,
  chopper: emblemHelicopter,
  ac130: emblemAc130,
  nuke: emblemRadiation,
};

const CALLSIGN_EMBLEM_ALIASES = {
  prestige10: emblemPrestige10,
  ac130: emblemAc130,
  knives: emblemKnives,
  harrier: emblemHarrier,
};

export function getCallsignCardImage(titleId) {
  return CALLSIGN_CARD_IMAGES[titleId] || cardTaskForce;
}

export function getCallsignEmblemImage(emblemId) {
  return CALLSIGN_EMBLEM_IMAGES[emblemId] || CALLSIGN_EMBLEM_ALIASES[emblemId] || emblemSkull;
}

export function getKillstreakImage(streakId) {
  return KILLSTREAK_IMAGES[streakId] || ksUav;
}

export function getPerkImage(perkId) {
  return PERK_IMAGES[perkId] || perkSleightOfHand;
}

function joinAvatarUrl(avatarBase, filename) {
  if (!avatarBase || !filename) return null;
  return avatarBase.endsWith('/') ? avatarBase + filename : `${avatarBase}/${filename}`;
}

export function Mw2Emblem({ id, avatarBase = null, className = '' }) {
  const tfFile = tetrisAvatarFilename(id);
  const [pixelBroken, setPixelBroken] = useState(false);

  useEffect(() => {
    setPixelBroken(false);
  }, [id, avatarBase]);

  const tfSrc = tfFile && avatarBase && !pixelBroken ? joinAvatarUrl(avatarBase, tfFile) : null;
  if (tfSrc) {
    return (
      <span className={`mw2-emblem-slot mw2-emblem-pixel-slot ${className}`.trim()} aria-hidden="true">
        <img
          className="mw2-emblem-img mw2-emblem-pixel"
          src={tfSrc}
          alt=""
          aria-hidden="true"
          loading="lazy"
          onError={() => setPixelBroken(true)}
        />
      </span>
    );
  }

  const isSpinning = id === 'spinning-10th';
  const src = getCallsignEmblemImage(id);
  return (
    <span className={`mw2-emblem-slot ${isSpinning ? 'mw2-emblem-spinning-slot' : ''} ${className}`.trim()} aria-hidden="true">
      <img
        className={`mw2-emblem-img ${isSpinning ? 'mw2-emblem-spin' : ''}`.trim()}
        src={src}
        alt=""
        aria-hidden="true"
        loading="lazy"
      />
    </span>
  );
}

export function Mw2PrestigeBadge({ prestige = 0, rank = 70, size = 'md', className = '' }) {
  const safePrestige = Math.max(0, Math.min(10, Math.trunc(Number(prestige) || 0)));
  const safeRank = Math.max(1, Math.min(70, Math.trunc(Number(rank) || 70)));
  const sizeClass = size === 'sm' ? 'mw2-prestige-sm' : size === 'lg' ? 'mw2-prestige-lg' : 'mw2-prestige-md';
  const combined = `mw2-prestige-svg ${sizeClass} ${className}`.trim();

  if (safePrestige === 10) {
    return (
      <span
        className={`mw2-prestige-badge mw2-prestige-10 ${sizeClass} ${className}`.trim()}
        aria-hidden="true"
      >
        <span className="mw2-prestige-spin-ring" aria-hidden="true" />
        <img
          className="mw2-prestige-img"
          src={emblemPrestige10}
          alt=""
          aria-hidden="true"
          loading="lazy"
        />
      </span>
    );
  }

  if (safePrestige === 0) {
    if (safeRank >= 70) {
      return (
        <span
          className={`mw2-prestige-badge mw2-prestige-commander ${sizeClass} ${className}`.trim()}
          aria-hidden="true"
        >
          <img
            className="mw2-prestige-img"
            src={emblemStar}
            alt=""
            aria-hidden="true"
            loading="lazy"
          />
        </span>
      );
    }
    return (
      <svg viewBox="0 0 40 40" className={combined} aria-hidden="true" fill="none">
        <path d="M20 3l14 6v14c0 7.2-5.6 12.2-14 14.5C11.6 35.2 6 30.2 6 23V9l14-6z" fill="#16231c" stroke="#7ee887" strokeWidth="2" />
        <path d="M12 19l8-6 8 6v4l-8-6-8 6v-4z" fill="#d8e8dc" />
        {safeRank >= 25 && <path d="M12 25.5l8-6 8 6v4l-8-6-8 6v-4z" fill="#7ee887" />}
      </svg>
    );
  }

  const palettes = {
    1: { outer: '#58b368', inner: '#102415', accent: '#d6f5dc' },
    2: { outer: '#7ca7cc', inner: '#111e2b', accent: '#e3f1fc' },
    3: { outer: '#d6974a', inner: '#24180b', accent: '#fce2b6' },
    4: { outer: '#c96b59', inner: '#26110e', accent: '#ffd4ca' },
    5: { outer: '#d45151', inner: '#260c0e', accent: '#ffccd0' },
    6: { outer: '#8c9da8', inner: '#11171c', accent: '#d9edf7' },
    7: { outer: '#4fd18b', inner: '#0b2417', accent: '#d2fce4' },
    8: { outer: '#4f96e8', inner: '#0c1b30', accent: '#cde5ff' },
    9: { outer: '#e04f60', inner: '#290a10', accent: '#ffd4da' },
  };
  const pal = palettes[safePrestige] || palettes[1];

  return (
    <svg viewBox="0 0 40 40" className={combined} aria-hidden="true" fill="none">
      <polygon
        points="20,2 25.5,7.5 33.5,6.5 32.5,14.5 38,20 32.5,25.5 33.5,33.5 25.5,32.5 20,38 14.5,32.5 6.5,33.5 7.5,25.5 2,20 7.5,14.5 6.5,6.5 14.5,7.5"
        fill={pal.inner}
        stroke={pal.outer}
        strokeWidth="2"
      />
      <polygon points="20,7.5 30,20 20,32.5 10,20" fill={pal.outer} fillOpacity="0.28" stroke={pal.accent} strokeWidth="1.4" />
      <circle cx="20" cy="20" r="6.4" fill={pal.inner} stroke={pal.outer} strokeWidth="1.5" />
      <text
        x="20"
        y="23.2"
        textAnchor="middle"
        fill={pal.accent}
        fontSize="10.5"
        fontWeight="700"
        fontFamily="system-ui, sans-serif"
      >
        {safePrestige}
      </text>
    </svg>
  );
}

export function Mw2PerkIcon({ id, pro = false, className = '' }) {
  const src = getPerkImage(id);
  return (
    <span
      className={`mw2-perk-badge-slot ${pro ? 'is-pro' : ''} ${className}`.trim()}
      aria-hidden="true"
    >
      <img
        className="mw2-perk-badge-img"
        src={src}
        alt=""
        aria-hidden="true"
        loading="lazy"
      />
    </span>
  );
}

export function Mw2KillstreakIcon({ id, className = '' }) {
  const src = getKillstreakImage(id);
  return (
    <span className={`mw2-ks-badge-slot ${className}`.trim()} aria-hidden="true">
      <img
        className="mw2-ks-badge-img"
        src={src}
        alt=""
        aria-hidden="true"
        loading="lazy"
      />
    </span>
  );
}

export function Mw2CallsignCard({ callsign, playerName, avatarBase = null, size = 'md' }) {
  const title = getCallsignTitle(callsign?.titleId);
  const cardArt = getCallsignCardImage(title.id);
  const displayName = formatTaggedName(playerName || 'Operator', callsign?.clanTag);
  return (
    <div
      className={`mw2-callsign-card mw2-callsign-banner mw2-card-theme-${title.id} ${size === 'lg' ? 'mw2-callsign-card-lg' : ''}`.trim()}
      data-theme={title.theme}
    >
      <img
        className="mw2-card-art"
        src={cardArt}
        alt=""
        aria-hidden="true"
        loading="lazy"
      />
      <span className="mw2-card-scrim" aria-hidden="true" />
      <span className="mw2-card-specular" aria-hidden="true" />
      <div className="mw2-emblem-box" aria-hidden="true">
        <Mw2Emblem id={callsign?.emblemId} avatarBase={avatarBase} />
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
  const secondarySpec = getSecondaryWeaponSpec(current.secondary);
  const attachmentSpec = getAttachmentSpec(current.attachment);
  const camoSpec = getWeaponCamo(current.camo);
  const statRows = computeWeaponStats(current.primary, current.attachment);
  const primaryImage = PRIMARY_WEAPON_IMAGES[current.primary] || weaponAcr;
  const secondaryImage = SECONDARY_WEAPON_IMAGES[current.secondary] || weaponSpas12;
  const secondaryAttachments = getSecondaryAttachments(current.secondary);

  const update = (patch) => {
    playEquip();
    onUpdateClass(activeIndex, patch);
  };

  const selectSecondary = (secondary) => {
    const keeps = getSecondaryAttachments(secondary).includes(current.secondaryAttachment);
    update({ secondary, secondaryAttachment: keeps ? current.secondaryAttachment : 'None' });
  };

  return (
    <section className="mw2-glass-panel" aria-label="Create a Class">
      <div className="mw2-panel-head">
        <div>
          <p className="mw2-panel-kicker">2009 Studio Armory &amp; Gunsmith</p>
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
          <div
            className={`mw2-blueprint-card mw2-camo-accent-${camoSpec.id}`}
            data-camo={camoSpec.id}
            aria-label="Primary weapon studio showcase and live stats"
          >
            <div className="mw2-blueprint-visual">
              <div className="mw2-blueprint-header">
                <div className="mw2-blueprint-title-group">
                  <span className="mw2-blueprint-class-badge">{weaponSpec.weaponClass}</span>
                  <strong className="mw2-blueprint-weapon-name">{current.primary}</strong>
                </div>
                <div className="mw2-blueprint-badges">
                  <span className="mw2-blueprint-attach-badge">
                    {current.attachment}
                    {attachmentSpec.summary ? ` · ${attachmentSpec.summary}` : ''}
                  </span>
                  <span className="mw2-blueprint-camo-badge" data-camo-badge={camoSpec.id}>
                    <i className={`mw2-camo-dot mw2-camo-${camoSpec.id}`} aria-hidden="true" />
                    {camoSpec.label}
                  </span>
                </div>
              </div>

              <div className={`mw2-blueprint-stage mw2-stage-camo-${camoSpec.id}`}>
                <img
                  src={primaryImage}
                  alt={`${current.primary} studio weapon render`}
                  className="mw2-weapon-render"
                  data-weapon-slug={weaponSpec.slug}
                />
              </div>

              <div className="mw2-blueprint-loadout-foot">
                <span>Class {activeIndex + 1} · {current.name.trim() || `Class ${activeIndex + 1}`}</span>
                <span>{current.equipment} · {current.specialGrenade} · {current.deathstreak}</span>
              </div>
            </div>

            <div className="mw2-showcase-side">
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

              <div className="mw2-secondary-preview" aria-label="Secondary weapon studio preview">
                <div className="mw2-secondary-meta">
                  <span className="mw2-secondary-kicker">Secondary</span>
                  <strong className="mw2-secondary-name">{current.secondary}</strong>
                  {current.secondaryAttachment !== 'None' && (
                    <span className="mw2-secondary-attach">+ {current.secondaryAttachment}</span>
                  )}
                  <span className="mw2-secondary-class">{secondarySpec.weaponClass}</span>
                </div>
                <div className="mw2-secondary-stage">
                  <img
                    src={secondaryImage}
                    alt={`${current.secondary} secondary studio render`}
                    className="mw2-secondary-render"
                    data-weapon-slug={secondarySpec.slug}
                  />
                </div>
              </div>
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

          <div className="mw2-gunsmith-section">
            <span className="mw2-gunsmith-label">Weapon Camo</span>
            <div className="mw2-camo-grid" role="group" aria-label="Weapon Camo">
              {WEAPON_CAMOS.map((camo) => (
                <button
                  key={camo.id}
                  type="button"
                  className="mw2-camo-chip"
                  aria-pressed={current.camo === camo.id}
                  onClick={() => update({ camo: camo.id })}
                >
                  <span className={`mw2-camo-swatch mw2-camo-${camo.id}`} aria-hidden="true" />
                  <span className="mw2-camo-text">
                    <strong className="mw2-chip-name">{camo.label}</strong>
                    <span className="mw2-chip-sub">{camo.finish}</span>
                  </span>
                </button>
              ))}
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
                    onClick={() => selectSecondary(sec)}
                  >
                    <strong className="mw2-chip-name">{sec}</strong>
                    <span className="mw2-chip-sub">{SECONDARY_CLASSES[sec] || 'Sidearm'}</span>
                  </button>
                ))}
              </div>
              <span className="mw2-gunsmith-label mw2-gunsmith-sublabel">Secondary Attachment</span>
              <div className="mw2-chip-grid" role="group" aria-label="Secondary Attachment">
                {secondaryAttachments.map((attach) => (
                  <button
                    key={attach}
                    type="button"
                    className="mw2-chip"
                    aria-pressed={current.secondaryAttachment === attach}
                    onClick={() => update({ secondaryAttachment: attach })}
                  >
                    <strong className="mw2-chip-name">{attach}</strong>
                    <span className="mw2-chip-sub">{SECONDARY_ATTACHMENT_SPECS[attach].summary}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="mw2-gunsmith-section">
              <span className="mw2-gunsmith-label">Lethal Equipment</span>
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

          <div className="mw2-gunsmith-split">
            <div className="mw2-gunsmith-section">
              <span className="mw2-gunsmith-label">Special Grenade</span>
              <div className="mw2-chip-grid mw2-chip-grid-tactical" role="group" aria-label="Special Grenade">
                {SPECIAL_GRENADE_OPTIONS.map((grenade) => (
                  <button
                    key={grenade}
                    type="button"
                    className="mw2-chip"
                    aria-pressed={current.specialGrenade === grenade}
                    onClick={() => update({ specialGrenade: grenade })}
                  >
                    <strong className="mw2-chip-name">{grenade}</strong>
                  </button>
                ))}
              </div>
            </div>

            <div className="mw2-gunsmith-section">
              <span className="mw2-gunsmith-label">Deathstreak</span>
              <div className="mw2-chip-grid mw2-chip-grid-equip" role="group" aria-label="Deathstreak">
                {DEATHSTREAK_OPTIONS.map((ds) => (
                  <button
                    key={ds.id}
                    type="button"
                    className="mw2-chip"
                    aria-pressed={current.deathstreak === ds.id}
                    onClick={() => update({ deathstreak: ds.id })}
                  >
                    <strong className="mw2-chip-name">{ds.id}</strong>
                    <span className="mw2-chip-sub">{ds.kills} Deaths</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="mw2-perks-board">
            {PERK_TIERS.map((tier) => {
              const isPro = Boolean(current[tier.proField]);
              return (
                <div key={tier.field} className={`mw2-perk-column mw2-perk-tier-${tier.tier}`}>
                  <div className="mw2-perk-tier-bar">
                    <span className="mw2-perk-tier-head">
                      <i className="mw2-perk-dot" aria-hidden="true" />
                      {tier.slotLabel}
                    </span>
                    <button
                      type="button"
                      className="mw2-pro-toggle"
                      aria-label={`${tier.slotLabel} Pro`}
                      aria-pressed={isPro}
                      onClick={() => update({ [tier.proField]: !isPro })}
                    >
                      {isPro ? 'Pro On' : 'Pro'}
                    </button>
                  </div>
                  <div className="mw2-perk-list" role="group" aria-label={tier.slotLabel}>
                    {tier.options.map((perk) => (
                      <button
                        key={perk.id}
                        type="button"
                        className={`mw2-perk-card mw2-perk-tier-${tier.tier} ${isPro ? 'is-pro' : ''}`}
                        aria-pressed={current[tier.field] === perk.id}
                        onClick={() => update({ [tier.field]: perk.id })}
                      >
                        <Mw2PerkIcon id={perk.id} pro={isPro} />
                        <span className="mw2-perk-text">
                          <strong className="mw2-perk-name">
                            {perk.id}
                            {isPro && <span className="mw2-perk-pro-pill">PRO</span>}
                          </strong>
                          <span className="mw2-perk-desc">{perk.desc}</span>
                          <span className="mw2-perk-pro-bonus">Pro: {perk.proDesc}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <p className="mw2-honest-note">
        Synced to Custom Class 1 &amp; Killstreaks when you launch.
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
                    <Mw2KillstreakIcon id={item.id} className="mw2-streak-slot-icon" />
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
                playEquip();
                onToggle(streak.id);
              }}
            >
              <span className="mw2-streak-kills">{streak.kills}</span>
              <Mw2KillstreakIcon id={streak.id} className="mw2-streak-icon-box" />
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
        Synced to Custom Class 1 &amp; Killstreaks when you launch.
      </p>
    </section>
  );
}

export function CallsignPanel({
  callsign,
  playerName,
  onChange,
  avatarBase = null,
  tetrisAvatars = [],
  arcadeProfileAvatar = '',
}) {
  const hasTetrisAvatars = Boolean(avatarBase && Array.isArray(tetrisAvatars) && tetrisAvatars.length > 0);
  const [emblemTab, setEmblemTab] = useState(() => (
    hasTetrisAvatars && isTetrisAvatarEmblem(callsign?.emblemId) ? 'tetris' : 'mw2'
  ));
  const userPickedTabRef = useRef(false);

  useEffect(() => {
    if (!hasTetrisAvatars) {
      setEmblemTab('mw2');
      return;
    }
    if (!userPickedTabRef.current) {
      setEmblemTab(isTetrisAvatarEmblem(callsign?.emblemId) ? 'tetris' : 'mw2');
    }
  }, [hasTetrisAvatars, callsign?.emblemId]);

  const orderedTetrisAvatars = useMemo(() => {
    if (!hasTetrisAvatars) return [];
    if (!arcadeProfileAvatar || !tetrisAvatars.includes(arcadeProfileAvatar)) return tetrisAvatars;
    return [arcadeProfileAvatar, ...tetrisAvatars.filter((f) => f !== arcadeProfileAvatar)];
  }, [hasTetrisAvatars, tetrisAvatars, arcadeProfileAvatar]);

  const activeEmblemTab = hasTetrisAvatars ? emblemTab : 'mw2';

  return (
    <section className="mw2-glass-panel" aria-label="Callsign">
      <div className="mw2-panel-head">
        <div>
          <p className="mw2-panel-kicker">Player Identity</p>
          <h2>Callsign &amp; Clan Tag</h2>
        </div>
      </div>

      <div className="mw2-callsign-preview-row">
        <Mw2CallsignCard callsign={callsign} playerName={playerName} avatarBase={avatarBase} size="lg" />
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
        <h3>Calling Card Title ({CALLSIGN_TITLES.length})</h3>
        <div className="mw2-titles-grid" role="group" aria-label="Calling card titles">
          {CALLSIGN_TITLES.map((title) => (
            <button
              key={title.id}
              type="button"
              className={`mw2-title-option mw2-card-theme-${title.id}`}
              data-theme={title.theme}
              aria-pressed={callsign.titleId === title.id}
              onClick={() => {
                playEquip();
                onChange({ titleId: title.id });
              }}
            >
              <img
                className="mw2-card-art"
                src={getCallsignCardImage(title.id)}
                alt=""
                aria-hidden="true"
                loading="lazy"
              />
              <span className="mw2-card-scrim" aria-hidden="true" />
              <span className="mw2-card-specular" aria-hidden="true" />
              <span className="mw2-title-label">{title.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="mw2-callsign-section">
        <div className="mw2-emblem-section-head">
          <h3>
            {hasTetrisAvatars
              ? 'Tactical Emblem'
              : `Tactical Emblem (${CALLSIGN_EMBLEMS.length})`}
          </h3>
          {hasTetrisAvatars && (
            <div className="mw2-emblem-tabs" role="group" aria-label="Emblem category">
              <button
                type="button"
                className="mw2-emblem-tab"
                aria-pressed={activeEmblemTab === 'tetris'}
                onClick={() => {
                  userPickedTabRef.current = true;
                  playTick();
                  setEmblemTab('tetris');
                }}
              >
                Tetris Friends ({tetrisAvatars.length})
              </button>
              <button
                type="button"
                className="mw2-emblem-tab"
                aria-pressed={activeEmblemTab === 'mw2'}
                onClick={() => {
                  userPickedTabRef.current = true;
                  playTick();
                  setEmblemTab('mw2');
                }}
              >
                MW2 Challenge ({CALLSIGN_EMBLEMS.length})
              </button>
            </div>
          )}
        </div>

        {activeEmblemTab === 'tetris' ? (
          <div className="mw2-emblems-grid mw2-tetris-avatars-grid" role="group" aria-label="Tetris Friends avatars">
            {orderedTetrisAvatars.map((filename) => {
              const tfId = makeTetrisAvatarEmblem(filename);
              if (!tfId) return null;
              const num = filename.replace(/\.gif$/i, '');
              const isArcadeProfile = Boolean(arcadeProfileAvatar && filename === arcadeProfileAvatar);
              return (
                <button
                  key={tfId}
                  type="button"
                  className={`mw2-emblem-option mw2-tetris-avatar-option ${isArcadeProfile ? 'is-arcade-profile' : ''}`.trim()}
                  aria-label={isArcadeProfile ? `Tetris Avatar ${num} (Arcade)` : `Tetris Avatar ${num}`}
                  aria-pressed={callsign.emblemId === tfId}
                  onClick={() => {
                    playEquip();
                    onChange({ emblemId: tfId, emblemCustomized: true });
                  }}
                >
                  <Mw2Emblem
                    id={tfId}
                    avatarBase={avatarBase}
                    className="mw2-emblem-option-slot mw2-tetris-avatar-slot"
                  />
                  <span className="mw2-tetris-avatar-label">
                    #{num}
                    {isArcadeProfile && <span className="mw2-arcade-avatar-pill">Arcade</span>}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="mw2-emblems-grid" role="group" aria-label="Tactical emblems">
            {CALLSIGN_EMBLEMS.map((emblem) => (
              <button
                key={emblem.id}
                type="button"
                className="mw2-emblem-option"
                aria-pressed={callsign.emblemId === emblem.id}
                onClick={() => {
                  playEquip();
                  onChange({ emblemId: emblem.id, emblemCustomized: true });
                }}
              >
                <Mw2Emblem id={emblem.id} className="mw2-emblem-option-slot" />
                <span>{emblem.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <p className="mw2-honest-note">
        Clan tag is sent to the game when you launch (up to 15 characters total). Title, emblem, and prestige sync live with everyone in your lobby room.
      </p>
    </section>
  );
}

const RANK_PRESETS = [
  { rank: 1, xp: 0, label: 'Lv 1 Private' },
  { rank: 20, xp: 245000, label: 'Lv 20 Sergeant' },
  { rank: 45, xp: 980000, label: 'Lv 45 1st Lt' },
  { rank: 55, xp: 1480000, label: 'Lv 55 Captain' },
  { rank: 70, xp: 2516000, label: 'Lv 70 Commander' },
];

export function BarracksPanel({ loadout, playerName, mapLabelById, onUpdateBarracks }) {
  const barracks = loadout?.barracks || DEFAULT_BARRACKS;
  const prestigeInfo = getPrestigeInfo(barracks.prestige);
  const rankTitle = getRankTitle(barracks.rank);
  const xpInfo = getRankXpProgress(barracks.rank, barracks.xp);
  const accolades = computeBarracksAccolades(loadout);
  const unlockedCount = accolades.filter((a) => a.unlocked).length;
  const lastMapName = barracks.lastMap ? (mapLabelById[barracks.lastMap] || barracks.lastMap) : 'None yet';

  const handleEnterPrestige = () => {
    const nextPrestige = Math.min(10, barracks.prestige + 1);
    playPrestige();
    onUpdateBarracks({ prestige: nextPrestige, rank: 70, xp: 2516000 });
  };

  return (
    <section className="mw2-glass-panel" aria-label="Barracks">
      <div className="mw2-panel-head">
        <div>
          <p className="mw2-panel-kicker">Service Record &amp; Prestige Mode</p>
          <h2>Barracks</h2>
        </div>
        {barracks.prestige < 10 ? (
          <button
            type="button"
            className="halo-btn halo-btn-gold"
            onClick={handleEnterPrestige}
          >
            Enter Prestige {barracks.prestige + 1}
          </button>
        ) : (
          <span className="mw2-count-pill mw2-prestige-max-pill">10th Prestige Master</span>
        )}
      </div>

      <div className="mw2-barracks-hero">
        <div className="mw2-barracks-rank-card">
          <div className="mw2-barracks-badge-stage">
            <Mw2PrestigeBadge prestige={barracks.prestige} rank={barracks.rank} size="lg" />
          </div>
          <div className="mw2-barracks-rank-meta">
            <span className="mw2-barracks-player">{formatTaggedName(playerName || 'Operator', loadout?.callsign?.clanTag)}</span>
            <strong className="mw2-barracks-title">
              {prestigeInfo.label} · Lv {barracks.rank} {rankTitle}
            </strong>
            <div className="mw2-xp-bar" aria-label={`Rank XP progress ${xpInfo.pct}%`}>
              <span className="mw2-xp-fill" style={{ width: `${xpInfo.pct}%` }} />
            </div>
            <span className="mw2-xp-caption">{xpInfo.label}</span>
          </div>
        </div>

        <div className="mw2-career-grid" role="list" aria-label="Career statistics">
          <div className="mw2-career-stat" role="listitem">
            <span className="mw2-career-label">Matches Launched</span>
            <strong className="mw2-career-val">{barracks.matchesLaunched}</strong>
          </div>
          <div className="mw2-career-stat" role="listitem">
            <span className="mw2-career-label">Maps Deployed</span>
            <strong className="mw2-career-val">{barracks.mapsPlayed.length} / 16</strong>
          </div>
          <div className="mw2-career-stat" role="listitem">
            <span className="mw2-career-label">Last Map</span>
            <strong className="mw2-career-val">{lastMapName}</strong>
          </div>
          <div className="mw2-career-stat" role="listitem">
            <span className="mw2-career-label">Accolades</span>
            <strong className="mw2-career-val">{unlockedCount} / {accolades.length}</strong>
          </div>
        </div>
      </div>

      <div className="mw2-callsign-section">
        <h3>Prestige Insignia (0–10)</h3>
        <div className="mw2-prestige-grid" role="group" aria-label="Prestige insignia">
          {PRESTIGE_LEVELS.map((item) => (
            <button
              key={item.level}
              type="button"
              className={`mw2-prestige-option ${item.level === 10 ? 'is-tenth' : ''}`}
              aria-pressed={barracks.prestige === item.level}
              onClick={() => {
                playPrestige();
                onUpdateBarracks({ prestige: item.level });
              }}
            >
              <Mw2PrestigeBadge prestige={item.level} rank={barracks.rank} size="md" />
              <span className="mw2-prestige-option-label">{item.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="mw2-callsign-section">
        <h3>Military Rank Level</h3>
        <div className="mw2-chip-grid mw2-rank-preset-grid" role="group" aria-label="Military rank level">
          {RANK_PRESETS.map((preset) => (
            <button
              key={preset.rank}
              type="button"
              className="mw2-chip"
              aria-pressed={barracks.rank === preset.rank}
              onClick={() => {
                playTick();
                onUpdateBarracks({ rank: preset.rank, xp: preset.xp });
              }}
            >
              <strong className="mw2-chip-name">{preset.label}</strong>
              <span className="mw2-chip-sub">Rank {preset.rank}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="mw2-callsign-section">
        <h3>Classic MW2 Accolades</h3>
        <div className="mw2-accolades-grid" role="list" aria-label="Classic MW2 Accolades">
          {accolades.map((acc) => (
            <div
              key={acc.id}
              role="listitem"
              className={`mw2-accolade-card ${acc.unlocked ? 'is-unlocked' : 'is-locked'}`}
              data-accolade={acc.id}
              data-unlocked={String(acc.unlocked)}
            >
              <span className="mw2-accolade-medal" aria-hidden="true">
                <svg viewBox="0 0 24 24" className="mw2-accolade-svg" fill="none">
                  <polygon points="12,2 14.8,8 21.2,8.8 16.5,13.2 17.8,19.6 12,16.4 6.2,19.6 7.5,13.2 2.8,8.8 9.2,8" fill="currentColor" fillOpacity={acc.unlocked ? '0.92' : '0.22'} stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </span>
              <div className="mw2-accolade-body">
                <strong className="mw2-accolade-name">{acc.label}</strong>
                <span className="mw2-accolade-desc">{acc.desc}</span>
                <span className="mw2-accolade-progress">{acc.progress}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <p className="mw2-honest-note">
        Local lobby service record saved per account in this browser. Launching matches earns lobby XP and unlocks accolades.
      </p>
    </section>
  );
}
