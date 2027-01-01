import React from 'react';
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
  getSecondaryWeaponSpec,
  getWeaponCamo,
  sanitizeClanTag,
  sortedKillstreaks,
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

export function Mw2Emblem({ id, className = 'mw2-emblem-svg' }) {
  switch (id) {
    case 'crosshair':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="none">
          <circle cx="16" cy="16" r="11" stroke="currentColor" strokeWidth="1.6" opacity="0.45" />
          <circle cx="16" cy="16" r="7.5" stroke="currentColor" strokeWidth="2.1" />
          <circle cx="16" cy="16" r="2.6" fill="#ebb05c" />
          <path d="M16 2v6.5M16 23.5V30M2 16h6.5M23.5 16H30" stroke="currentColor" strokeWidth="2.2" strokeLinecap="square" />
        </svg>
      );
    case 'wings':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M16 7l3.4 6L16 26l-3.4-13L16 7z" fill="#ebb05c" />
          <path d="M12.5 12L2 8.5l2.5 4.2 5.5 1.8-6.2.8 2 3.2 6.8-.5-3.2 2.7 3.8.5 1-6.5-1.7-2.7z" />
          <path d="M19.5 12L30 8.5l-2.5 4.2-5.5 1.8 6.2.8-2 3.2-6.8-.5 3.2 2.7-3.8.5-1-6.5 1.7-2.7z" />
        </svg>
      );
    case 'star':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="none">
          <circle cx="16" cy="16" r="13" stroke="currentColor" strokeWidth="1.5" opacity="0.4" />
          <path d="M16 3l3.8 8 8.8 1.2-6.4 6 1.6 8.8-7.8-4.2-7.8 4.2 1.6-8.8-6.4-6 8.8-1.2L16 3z" fill="currentColor" />
          <path d="M16 8.2l2 4.2 4.6.6-3.3 3.1.8 4.6-4.1-2.2-4.1 2.2.8-4.6-3.3-3.1 4.6-.6L16 8.2z" fill="#ebb05c" />
        </svg>
      );
    case 'shield':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="none">
          <path d="M16 3l10 4v8.2c0 6.5-4.3 11.4-10 13.8-5.7-2.4-10-7.3-10-13.8V7l10-4z" stroke="currentColor" strokeWidth="2.2" fill="currentColor" fillOpacity="0.2" />
          <path d="M16 8.5l5 2.5v4.5c0 3.3-2.1 5.9-5 7.4-2.9-1.5-5-4.1-5-7.4V11l5-2.5z" fill="#ebb05c" />
          <path d="M16 11.5v8.5" stroke="#08100d" strokeWidth="1.8" />
        </svg>
      );
    case 'radiation':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <circle cx="16" cy="16" r="13.5" fill="none" stroke="#ebb05c" strokeWidth="1.4" opacity="0.55" />
          <circle cx="16" cy="16" r="2.8" fill="#ebb05c" />
          <path d="M13.5 11.6L8.8 3.6A14 14 0 0 0 2 16h9.2a4.8 4.8 0 0 1 2.3-4.4z" />
          <path d="M18.5 11.6l4.7-8A14 14 0 0 1 30 16h-9.2a4.8 4.8 0 0 0-2.3-4.4z" />
          <path d="M16 20.8a4.8 4.8 0 0 1-2.5-.7l-4.7 8a14 14 0 0 0 14.4 0l-4.7-8a4.8 4.8 0 0 1-2.5.7z" />
        </svg>
      );
    case 'helicopter':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <rect x="3" y="6" width="26" height="2.4" fill="#ebb05c" />
          <rect x="14.7" y="8" width="2.6" height="4" />
          <path d="M9 12h11c4.2 0 7 2.4 7 5.6 0 2.1-1.6 3.9-4.5 3.9H13.5L6 18.5H3.5l-1-3h3l1.5 1.3L9 12z" />
          <path d="M17.5 14h4.5c1.8 0 3 .9 3 2.2 0 1-1 1.6-2.5 1.6h-5V14z" fill="#08100d" opacity="0.65" />
          <path d="M11 23.8h13v2H11zM14 21.5h2v2.5h-2zm6 0h2v2.5h-2z" opacity="0.85" />
        </svg>
      );
    case 'lightning':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M19.4 2L6.5 17.8h8.1L12.2 30 25.5 13.8h-8.2L19.4 2z" />
          <path d="M18.2 5.4l-7.2 10h5.4l-1.5 8.8 7.5-9.2h-5.6l1.4-9.6z" fill="#ebb05c" opacity="0.72" />
        </svg>
      );
    case 'prestige-skull':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="none">
          <polygon points="16,1.5 19.6,7.2 26.2,5.8 24.8,12.4 30.5,16 24.8,19.6 26.2,26.2 19.6,24.8 16,30.5 12.4,24.8 5.8,26.2 7.2,19.6 1.5,16 7.2,12.4 5.8,5.8 12.4,7.2" fill="#d9a441" stroke="#ffe599" strokeWidth="1" />
          <circle cx="16" cy="16" r="8.6" fill="#181207" stroke="#f7d36e" strokeWidth="1.4" />
          <path d="M16 9.6c-3.4 0-5.8 2.3-5.8 5.4 0 1.9.9 3.4 2.2 4.2v2.4h2.1v-1.4h1v1.4h1v-1.4h1v1.4h2.1v-2.4c1.3-.8 2.2-2.3 2.2-4.2 0-3.1-2.4-5.4-5.8-5.4z" fill="#fff2c2" />
          <circle cx="13.7" cy="15.3" r="1.4" fill="#181207" />
          <circle cx="18.3" cy="15.3" r="1.4" fill="#181207" />
          <path d="M16 16.8l-1 1.6h2l-1-1.6z" fill="#181207" />
        </svg>
      );
    case 'ac130-gunship':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <circle cx="16" cy="16" r="13.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeDasharray="3 3" opacity="0.48" />
          <path d="M14.7 3h2.6v9.2L29 15.2v2.6l-11.7-1.6v6.6l4.6 2.8v2L16 25.9l-5.9 1.7v-2l4.6-2.8v-6.6L3 17.8v-2.6l11.7-3V3z" />
          <circle cx="8.6" cy="12.2" r="1.5" fill="#ebb05c" />
          <circle cx="11.6" cy="11.4" r="1.3" fill="#ebb05c" />
          <circle cx="20.4" cy="11.4" r="1.3" fill="#ebb05c" />
          <circle cx="23.4" cy="12.2" r="1.5" fill="#ebb05c" />
        </svg>
      );
    case 'crossed-knives':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="none">
          <path d="M5 24l15-16 6-3-3 6-15 16-3-3z" fill="currentColor" />
          <path d="M27 24L12 8 6 5l3 6 15 16 3-3z" fill="#d7e7dd" opacity="0.88" />
          <path d="M7 20l5 5M25 20l-5 5" stroke="#ebb05c" strokeWidth="2.4" strokeLinecap="round" />
          <circle cx="16" cy="15.5" r="2.2" fill="#ebb05c" />
        </svg>
      );
    case 'harrier-jet':
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M16 2.5l3 9.4 10 5.2v2.7l-10-2.1-1.2 6 3.8 2.6v1.8L16 26.5l-5.6 1.6v-1.8l3.8-2.6-1.2-6-10 2.1v-2.7l10-5.2 3-9.4z" />
          <path d="M16 6.2l1.4 5.8h-2.8L16 6.2z" fill="#ebb05c" />
          <path d="M11 21.5l-2 4M21 21.5l2 4" stroke="#ebb05c" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'skull':
    default:
      return (
        <svg viewBox="0 0 32 32" className={className} aria-hidden="true" fill="currentColor">
          <path d="M16 3C9.6 3 5 7.5 5 13.4c0 3.7 1.9 6.6 4.5 8.1V26h3v-2.2h2V26h3v-2.2h2V26h3v-4.5c2.6-1.5 4.5-4.4 4.5-8.1C27 7.5 22.4 3 16 3zm-4.5 13.2a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5zm4.5 3.4l-1.8-2.6h3.6L16 19.6zm4.5-3.4a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z" />
          <path d="M11.5 13.7m-1.2 0a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0M20.5 13.7m-1.2 0a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0" fill="#ebb05c" opacity="0.85" />
        </svg>
      );
  }
}

export function Mw2PrestigeBadge({ prestige = 0, rank = 70, size = 'md', className = '' }) {
  const safePrestige = Math.max(0, Math.min(10, Math.trunc(Number(prestige) || 0)));
  const safeRank = Math.max(1, Math.min(70, Math.trunc(Number(rank) || 70)));
  const sizeClass = size === 'sm' ? 'mw2-prestige-sm' : size === 'lg' ? 'mw2-prestige-lg' : 'mw2-prestige-md';
  const combined = `mw2-prestige-svg ${sizeClass} ${className}`.trim();

  if (safePrestige === 10) {
    return (
      <svg viewBox="0 0 40 40" className={`${combined} mw2-prestige-10`} aria-hidden="true" fill="none">
        <g className="mw2-prestige-spin-ring">
          <polygon
            points="20,1.5 24,8.5 31.8,6.2 29.8,14 38,17.2 31.2,22 34.4,29.6 26.2,29 24.4,37 20,31.5 15.6,37 13.8,29 5.6,29.6 8.8,22 2,17.2 10.2,14 8.2,6.2 16,8.5"
            fill="#d9a441"
            stroke="#fff0b3"
            strokeWidth="1.2"
          />
        </g>
        <circle cx="20" cy="20" r="11.2" fill="#171105" stroke="#f7cf63" strokeWidth="1.8" />
        <path
          d="M20 11.4c-4.4 0-7.4 3-7.4 6.9 0 2.5 1.2 4.4 2.9 5.4v3h2.6v-1.8h1.2v1.8h1.4v-1.8h1.2v1.8h2.6v-3c1.7-1 2.9-2.9 2.9-5.4 0-3.9-3-6.9-7.4-6.9z"
          fill="#ffefbd"
        />
        <circle cx="17.1" cy="18.6" r="1.8" fill="#171105" />
        <circle cx="22.9" cy="18.6" r="1.8" fill="#171105" />
        <path d="M20 20.5l-1.3 2.1h2.6L20 20.5z" fill="#171105" />
      </svg>
    );
  }

  if (safePrestige === 0) {
    if (safeRank >= 70) {
      return (
        <svg viewBox="0 0 40 40" className={combined} aria-hidden="true" fill="none">
          <polygon points="20,2 34,9 34,27 20,38 6,27 6,9" fill="#1a261f" stroke="#d9b25f" strokeWidth="2" />
          <circle cx="20" cy="20" r="10.5" stroke="#f5d57a" strokeWidth="1.4" strokeDasharray="3 2" />
          <path d="M20 9l2.4 5 5.4.7-4 3.8 1 5.4L20 21.3l-4.8 2.6 1-5.4-4-3.8 5.4-.7L20 9z" fill="#f5d57a" />
          <circle cx="11.5" cy="15" r="1.6" fill="#7ee887" />
          <circle cx="28.5" cy="15" r="1.6" fill="#7ee887" />
          <circle cx="20" cy="31" r="1.8" fill="#f5d57a" />
        </svg>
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

export function Mw2PerkIcon({ id, className = 'mw2-perk-svg' }) {
  switch (id) {
    case 'Sleight of Hand':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <rect x="6" y="4" width="6" height="14" rx="1" stroke="currentColor" strokeWidth="1.8" fill="currentColor" fillOpacity="0.2" />
          <path d="M15 7l4 4-4 4M19 11h-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'Marathon':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <circle cx="15.5" cy="5.5" r="2.2" fill="currentColor" />
          <path d="M7 13l4-3 3.5 2.5 3.5-2M11 10l-2 6 4 1.5 1 3.5M6 19l3-3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'Scavenger':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <rect x="4" y="8" width="16" height="11" rx="2" stroke="currentColor" strokeWidth="1.8" fill="currentColor" fillOpacity="0.2" />
          <path d="M8 8V6a4 4 0 0 1 8 0v2M9 13.5h6M12 11v5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'Bling':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <polygon points="12,3 20,10 12,21 4,10" stroke="currentColor" strokeWidth="1.8" fill="currentColor" fillOpacity="0.22" />
          <path d="M4 10h16M9 10l3-7 3 7-3 11-3-11z" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      );
    case 'Stopping Power':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <path d="M5 12h9l5-3v6l-5-3" fill="currentColor" />
          <path d="M4 8h6M4 16h6M18 6l3 2M18 18l3-2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'Cold-Blooded':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <path d="M12 3v18M4.5 7.5l15 9M19.5 7.5l-15 9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
        </svg>
      );
    case 'Lightweight':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <path d="M4 15c4-7 10-10 16-10-1 7-5 12-12 13l-4 2v-5z" stroke="currentColor" strokeWidth="1.8" fill="currentColor" fillOpacity="0.22" />
          <path d="M6 18L16 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'Hardline':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <path d="M12 4l2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5-3.6-3.5 5-.7L12 4z" stroke="currentColor" strokeWidth="1.6" fill="currentColor" fillOpacity="0.24" />
          <path d="M18 4v4M16 6h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'Commando':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <path d="M5 19l11-12 4-2-2 4-11 12-2-2z" fill="currentColor" />
          <path d="M7 15l4 4" stroke="#08100d" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'Ninja':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="1.8" fill="currentColor" fillOpacity="0.2" />
          <path d="M5.5 11.5h13" stroke="currentColor" strokeWidth="2.2" />
          <circle cx="9.2" cy="11.5" r="1.1" fill="#08100d" />
          <circle cx="14.8" cy="11.5" r="1.1" fill="#08100d" />
        </svg>
      );
    case 'Steady Aim':
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <circle cx="12" cy="12" r="7" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="12" cy="12" r="2" fill="currentColor" />
          <path d="M12 2v4M12 18v4M2 12h4M18 12h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="square" />
        </svg>
      );
    case 'SitRep':
    default:
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
          <path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z" stroke="currentColor" strokeWidth="1.8" fill="currentColor" fillOpacity="0.2" />
          <circle cx="12" cy="12" r="2.6" fill="currentColor" />
        </svg>
      );
  }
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
  const secondarySpec = getSecondaryWeaponSpec(current.secondary);
  const attachmentSpec = getAttachmentSpec(current.attachment);
  const camoSpec = getWeaponCamo(current.camo);
  const statRows = computeWeaponStats(current.primary, current.attachment);
  const primaryImage = PRIMARY_WEAPON_IMAGES[current.primary] || weaponAcr;
  const secondaryImage = SECONDARY_WEAPON_IMAGES[current.secondary] || weaponSpas12;

  const update = (patch) => {
    playEquip();
    onUpdateClass(activeIndex, patch);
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
                    onClick={() => update({ secondary: sec })}
                  >
                    <strong className="mw2-chip-name">{sec}</strong>
                    <span className="mw2-chip-sub">{SECONDARY_CLASSES[sec] || 'Sidearm'}</span>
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
                        <span className="mw2-perk-icon-box" aria-hidden="true">
                          <Mw2PerkIcon id={perk.id} />
                        </span>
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
                playEquip();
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
              <span className="mw2-title-scrim">{title.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="mw2-callsign-section">
        <h3>Tactical Emblem ({CALLSIGN_EMBLEMS.length})</h3>
        <div className="mw2-emblems-grid" role="group" aria-label="Tactical emblems">
          {CALLSIGN_EMBLEMS.map((emblem) => (
            <button
              key={emblem.id}
              type="button"
              className="mw2-emblem-option"
              aria-pressed={callsign.emblemId === emblem.id}
              onClick={() => {
                playEquip();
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
