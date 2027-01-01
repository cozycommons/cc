const LOADOUT_KEY_PREFIX = 'arcade.mw2.loadout.v1';

export const PRIMARY_WEAPONS = [
  'ACR',
  'Intervention',
  'UMP45',
  'SCAR-H',
  'FAMAS',
  'M4A1',
  'TAR-21',
  'MP5K',
];

export const WEAPON_STAT_ROWS = [
  { key: 'damage', label: 'Damage' },
  { key: 'accuracy', label: 'Accuracy' },
  { key: 'range', label: 'Range' },
  { key: 'fireRate', label: 'Fire Rate' },
  { key: 'mobility', label: 'Mobility' },
];

export const PRIMARY_WEAPON_SPECS = {
  ACR: {
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 64, accuracy: 92, range: 78, fireRate: 74, mobility: 66 },
  },
  Intervention: {
    weaponClass: 'Sniper Rifle',
    shortClass: 'SNIPER',
    stats: { damage: 96, accuracy: 94, range: 96, fireRate: 24, mobility: 48 },
  },
  UMP45: {
    weaponClass: 'SMG',
    shortClass: 'SMG',
    stats: { damage: 72, accuracy: 70, range: 64, fireRate: 68, mobility: 88 },
  },
  'SCAR-H': {
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 82, accuracy: 78, range: 76, fireRate: 62, mobility: 64 },
  },
  FAMAS: {
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 78, accuracy: 86, range: 82, fireRate: 80, mobility: 66 },
  },
  M4A1: {
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 66, accuracy: 82, range: 74, fireRate: 82, mobility: 68 },
  },
  'TAR-21': {
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 80, accuracy: 68, range: 72, fireRate: 78, mobility: 68 },
  },
  MP5K: {
    weaponClass: 'SMG',
    shortClass: 'SMG',
    stats: { damage: 66, accuracy: 62, range: 50, fireRate: 86, mobility: 92 },
  },
};

export const ATTACHMENTS = [
  'Red Dot Sight',
  'FMJ',
  'Silencer',
  'Extended Mags',
  'Thermal',
  'Holographic',
];

export const ATTACHMENT_SPECS = {
  'Red Dot Sight': { summary: '+ACC', deltas: { accuracy: 8 } },
  FMJ: { summary: '+DMG', deltas: { damage: 10 } },
  Silencer: { summary: '-RNG · Stealth', deltas: { range: -14 } },
  'Extended Mags': { summary: '-MOB · +Ammo', deltas: { mobility: -6 } },
  Thermal: { summary: '+RNG / -MOB', deltas: { range: 12, mobility: -8 } },
  Holographic: { summary: '+ACC / +DMG', deltas: { accuracy: 6, damage: 4 } },
};

export const SECONDARIES = [
  'SPAS-12',
  'Desert Eagle',
  'G18',
  'M93 Raffica',
  'AA-12',
];

export const SECONDARY_CLASSES = {
  'SPAS-12': 'Shotgun',
  'Desert Eagle': 'Handgun',
  G18: 'Machine Pistol',
  'M93 Raffica': 'Burst Pistol',
  'AA-12': 'Auto Shotgun',
};

export const EQUIPMENT_OPTIONS = [
  'Semtex',
  'Frag',
  'Throwing Knife',
  'Claymore',
];

export const PERK_1_OPTIONS = [
  'Sleight of Hand',
  'Marathon',
  'Scavenger',
  'Bling',
];

export const PERK_2_OPTIONS = [
  'Stopping Power',
  'Cold-Blooded',
  'Lightweight',
  'Hardline',
];

export const PERK_3_OPTIONS = [
  'Commando',
  'Ninja',
  'Steady Aim',
  'SitRep',
];

export const PERK_TIERS = [
  {
    field: 'perk1',
    slotLabel: 'Perk 1',
    tier: 'blue',
    options: [
      { id: 'Sleight of Hand', desc: 'Faster reload' },
      { id: 'Marathon', desc: 'Unlimited sprint' },
      { id: 'Scavenger', desc: 'Resupply ammo' },
      { id: 'Bling', desc: 'Dual attachments' },
    ],
  },
  {
    field: 'perk2',
    slotLabel: 'Perk 2',
    tier: 'red',
    options: [
      { id: 'Stopping Power', desc: '+Bullet damage' },
      { id: 'Cold-Blooded', desc: 'Stealth vs air' },
      { id: 'Lightweight', desc: 'Faster sprint' },
      { id: 'Hardline', desc: '-1 killstreak' },
    ],
  },
  {
    field: 'perk3',
    slotLabel: 'Perk 3',
    tier: 'gold',
    options: [
      { id: 'Commando', desc: 'Melee lunge' },
      { id: 'Ninja', desc: 'Silent steps' },
      { id: 'Steady Aim', desc: 'Tighter hipfire' },
      { id: 'SitRep', desc: 'Spot explosives' },
    ],
  },
];

export function getPrimaryWeaponSpec(weaponName) {
  return PRIMARY_WEAPON_SPECS[weaponName] || PRIMARY_WEAPON_SPECS.ACR;
}

export function getAttachmentSpec(attachmentName) {
  return ATTACHMENT_SPECS[attachmentName] || { summary: '', deltas: {} };
}

export function computeWeaponStats(weaponName, attachmentName) {
  const spec = getPrimaryWeaponSpec(weaponName);
  const { deltas } = getAttachmentSpec(attachmentName);
  return WEAPON_STAT_ROWS.map(({ key, label }) => {
    const base = spec.stats[key] ?? 50;
    const rawDelta = deltas[key] ?? 0;
    const total = Math.max(0, Math.min(100, base + rawDelta));
    const delta = total - base;
    return { key, label, base, delta, total };
  });
}

export const DEFAULT_CLASSES = [
  {
    name: 'Assault',
    primary: 'ACR',
    attachment: 'Red Dot Sight',
    secondary: 'SPAS-12',
    equipment: 'Semtex',
    perk1: 'Sleight of Hand',
    perk2: 'Stopping Power',
    perk3: 'Commando',
  },
  {
    name: 'Sniper',
    primary: 'Intervention',
    attachment: 'FMJ',
    secondary: 'Desert Eagle',
    equipment: 'Throwing Knife',
    perk1: 'Sleight of Hand',
    perk2: 'Stopping Power',
    perk3: 'Steady Aim',
  },
  {
    name: 'SMG Rush',
    primary: 'UMP45',
    attachment: 'Silencer',
    secondary: 'G18',
    equipment: 'Semtex',
    perk1: 'Marathon',
    perk2: 'Lightweight',
    perk3: 'Ninja',
  },
  {
    name: 'Heavy',
    primary: 'SCAR-H',
    attachment: 'Extended Mags',
    secondary: 'AA-12',
    equipment: 'Claymore',
    perk1: 'Scavenger',
    perk2: 'Stopping Power',
    perk3: 'SitRep',
  },
  {
    name: 'Stealth',
    primary: 'FAMAS',
    attachment: 'Silencer',
    secondary: 'M93 Raffica',
    equipment: 'Frag',
    perk1: 'Bling',
    perk2: 'Cold-Blooded',
    perk3: 'Ninja',
  },
];

export const KILLSTREAKS = [
  { id: 'uav', kills: 3, label: 'UAV', desc: 'Reveals enemy positions on radar.' },
  { id: 'care_package', kills: 4, label: 'Care Package', desc: 'Airdrops a random killstreak or ammo.' },
  { id: 'predator', kills: 5, label: 'Predator Missile', desc: 'Remote-controlled air-to-ground missile.' },
  { id: 'airstrike', kills: 6, label: 'Precision Airstrike', desc: 'Directional twin-jet bombing run.' },
  { id: 'harrier', kills: 7, label: 'Harrier Strike', desc: 'Airstrike plus hovering attack jet.' },
  { id: 'airdrop', kills: 8, label: 'Emergency Airdrop', desc: 'Drops four random supply crates.' },
  { id: 'pavelow', kills: 9, label: 'Pave Low', desc: 'Heavily armored assault helicopter.' },
  { id: 'chopper', kills: 11, label: 'Chopper Gunner', desc: 'Man the turret of an Apache gunship.' },
  { id: 'ac130', kills: 11, label: 'AC-130', desc: 'Operate 25mm, 40mm, and 105mm cannons.' },
  { id: 'nuke', kills: 25, label: 'Tactical Nuke', desc: 'Ends the match in nuclear victory.' },
];

export const DEFAULT_KILLSTREAKS = ['uav', 'harrier', 'nuke'];

export const CALLSIGN_TITLES = [
  { id: '1v1-rust', label: '1v1 RUST', theme: 'rust' },
  { id: 'task-force', label: 'TASK FORCE', theme: 'taskforce' },
  { id: 'ghost-ops', label: 'GHOST OPS', theme: 'ghost' },
  { id: 'nuke-ready', label: 'NUKE READY', theme: 'nuke' },
  { id: 'quickscoper', label: 'QUICKSCOPER', theme: 'sniper' },
  { id: 'favela-runner', label: 'FAVELA RUNNER', theme: 'favela' },
  { id: 'terminal-velocity', label: 'TERMINAL VELOCITY', theme: 'terminal' },
  { id: 'snow-patrol', label: 'SNOW PATROL', theme: 'snow' },
  { id: 'headshots', label: 'HEADSHOTS', theme: 'crimson' },
  { id: 'clutch', label: 'CLUTCH', theme: 'gold' },
  { id: 'airborne', label: 'AIRBORNE', theme: 'airborne' },
  { id: 'veteran', label: 'VETERAN', theme: 'veteran' },
];

export const CALLSIGN_EMBLEMS = [
  { id: 'skull', label: 'Skull' },
  { id: 'crosshair', label: 'Crosshair' },
  { id: 'wings', label: 'Wings' },
  { id: 'star', label: 'Star' },
  { id: 'shield', label: 'Shield' },
  { id: 'radiation', label: 'Radiation' },
  { id: 'helicopter', label: 'Helicopter' },
  { id: 'lightning', label: 'Lightning' },
];

export const DEFAULT_CALLSIGN = {
  clanTag: '',
  titleId: 'task-force',
  emblemId: 'skull',
};

const VALID_KILLSTREAK_IDS = new Set(KILLSTREAKS.map((k) => k.id));
const VALID_TITLE_IDS = new Set(CALLSIGN_TITLES.map((t) => t.id));
const VALID_EMBLEM_IDS = new Set(CALLSIGN_EMBLEMS.map((e) => e.id));

function pickValid(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

export const MAX_GAMERTAG_LENGTH = 15;

export function sanitizeClanTag(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
}

export function formatTaggedName(name, clanTag) {
  const tag = sanitizeClanTag(clanTag);
  const cleanName = String(name || '').trim();
  if (!tag) return cleanName.slice(0, MAX_GAMERTAG_LENGTH).trimEnd();
  const prefix = `[${tag}]`;
  if (!cleanName) return prefix;
  if (cleanName.toUpperCase().startsWith(`${prefix} `) || cleanName.toUpperCase() === prefix) {
    return cleanName.slice(0, MAX_GAMERTAG_LENGTH).trimEnd();
  }
  return `${prefix} ${cleanName}`.slice(0, MAX_GAMERTAG_LENGTH).trimEnd();
}

export function defaultMw2Loadout() {
  return {
    activeClassIndex: 0,
    classes: DEFAULT_CLASSES.map((cls) => ({ ...cls })),
    killstreaks: [...DEFAULT_KILLSTREAKS],
    callsign: { ...DEFAULT_CALLSIGN },
  };
}

export function normalizeMw2Loadout(raw) {
  const base = defaultMw2Loadout();
  if (!raw || typeof raw !== 'object') return base;

  const classes = DEFAULT_CLASSES.map((fallback, idx) => {
    const item = Array.isArray(raw.classes) ? raw.classes[idx] : null;
    if (!item || typeof item !== 'object') return { ...fallback };
    const cleanName = typeof item.name === 'string' ? item.name.slice(0, 18) : fallback.name;
    return {
      name: cleanName,
      primary: pickValid(item.primary, PRIMARY_WEAPONS, fallback.primary),
      attachment: pickValid(item.attachment, ATTACHMENTS, fallback.attachment),
      secondary: pickValid(item.secondary, SECONDARIES, fallback.secondary),
      equipment: pickValid(item.equipment, EQUIPMENT_OPTIONS, fallback.equipment),
      perk1: pickValid(item.perk1, PERK_1_OPTIONS, fallback.perk1),
      perk2: pickValid(item.perk2, PERK_2_OPTIONS, fallback.perk2),
      perk3: pickValid(item.perk3, PERK_3_OPTIONS, fallback.perk3),
    };
  });

  const activeClassIndex = Number.isInteger(raw.activeClassIndex)
    && raw.activeClassIndex >= 0
    && raw.activeClassIndex < classes.length
    ? raw.activeClassIndex
    : 0;

  let killstreaks = base.killstreaks;
  if (Array.isArray(raw.killstreaks)) {
    const unique = [];
    for (const id of raw.killstreaks) {
      if (VALID_KILLSTREAK_IDS.has(id) && !unique.includes(id)) unique.push(id);
      if (unique.length === 3) break;
    }
    killstreaks = unique;
  }

  const rawCallsign = raw.callsign && typeof raw.callsign === 'object' ? raw.callsign : {};
  const callsign = {
    clanTag: sanitizeClanTag(rawCallsign.clanTag),
    titleId: VALID_TITLE_IDS.has(rawCallsign.titleId) ? rawCallsign.titleId : DEFAULT_CALLSIGN.titleId,
    emblemId: VALID_EMBLEM_IDS.has(rawCallsign.emblemId) ? rawCallsign.emblemId : DEFAULT_CALLSIGN.emblemId,
  };

  return { activeClassIndex, classes, killstreaks, callsign };
}

export function loadoutStorageKey(account) {
  return account ? `${LOADOUT_KEY_PREFIX}:${account}` : LOADOUT_KEY_PREFIX;
}

export function loadMw2Loadout(account) {
  try {
    const raw = localStorage.getItem(loadoutStorageKey(account));
    return raw ? normalizeMw2Loadout(JSON.parse(raw)) : defaultMw2Loadout();
  } catch {
    return defaultMw2Loadout();
  }
}

export function saveMw2Loadout(account, loadout) {
  const normalized = normalizeMw2Loadout(loadout);
  try {
    localStorage.setItem(loadoutStorageKey(account), JSON.stringify(normalized));
  } catch {
    /* private window */
  }
  return normalized;
}

export function toggleKillstreak(currentIds, streakId) {
  if (!VALID_KILLSTREAK_IDS.has(streakId)) return currentIds;
  if (currentIds.includes(streakId)) {
    return currentIds.filter((id) => id !== streakId);
  }
  if (currentIds.length >= 3) {
    return [...currentIds.slice(1), streakId];
  }
  return [...currentIds, streakId];
}

export function sortedKillstreaks(streakIds) {
  const order = new Map(KILLSTREAKS.map((k, idx) => [k.id, idx]));
  return streakIds
    .map((id) => KILLSTREAKS.find((k) => k.id === id))
    .filter(Boolean)
    .sort((a, b) => a.kills - b.kills || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

export function getCallsignTitle(titleId) {
  return CALLSIGN_TITLES.find((t) => t.id === titleId) || CALLSIGN_TITLES[0];
}

export function getCallsignEmblem(emblemId) {
  return CALLSIGN_EMBLEMS.find((e) => e.id === emblemId) || CALLSIGN_EMBLEMS[0];
}

export function summarizeClass(cls, index) {
  if (!cls) return '';
  const trimmed = String(cls.name || '').trim();
  const slotLabel = trimmed && trimmed !== `Class ${index + 1}`
    ? `Class ${index + 1} (${trimmed})`
    : `Class ${index + 1}`;
  return `${slotLabel} · ${cls.primary} / ${cls.perk1} / ${cls.perk2} / ${cls.perk3}`;
}
