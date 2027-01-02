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
    slug: 'acr',
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 64, accuracy: 92, range: 78, fireRate: 74, mobility: 66 },
  },
  Intervention: {
    slug: 'intervention',
    weaponClass: 'Sniper Rifle',
    shortClass: 'SNIPER',
    stats: { damage: 96, accuracy: 94, range: 96, fireRate: 24, mobility: 48 },
  },
  UMP45: {
    slug: 'ump45',
    weaponClass: 'SMG',
    shortClass: 'SMG',
    stats: { damage: 72, accuracy: 70, range: 64, fireRate: 68, mobility: 88 },
  },
  'SCAR-H': {
    slug: 'scarh',
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 82, accuracy: 78, range: 76, fireRate: 62, mobility: 64 },
  },
  FAMAS: {
    slug: 'famas',
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 78, accuracy: 86, range: 82, fireRate: 80, mobility: 66 },
  },
  M4A1: {
    slug: 'm4a1',
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 66, accuracy: 82, range: 74, fireRate: 82, mobility: 68 },
  },
  'TAR-21': {
    slug: 'tar21',
    weaponClass: 'Assault Rifle',
    shortClass: 'AR',
    stats: { damage: 80, accuracy: 68, range: 72, fireRate: 78, mobility: 68 },
  },
  MP5K: {
    slug: 'mp5k',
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

export const WEAPON_CAMOS = [
  { id: 'default', label: 'Factory', finish: 'Standard Issue' },
  { id: 'woodland', label: 'Woodland', finish: '5 Headshots' },
  { id: 'desert', label: 'Desert', finish: 'Standard Issue' },
  { id: 'arctic', label: 'Arctic', finish: 'Standard Issue' },
  { id: 'digital', label: 'Digital', finish: '15 Headshots' },
  { id: 'urban', label: 'Urban', finish: '30 Headshots' },
  { id: 'blue-tiger', label: 'Blue Tiger', finish: '75 Headshots' },
  { id: 'red-tiger', label: 'Red Tiger', finish: '150 Headshots' },
  { id: 'fall', label: 'Fall', finish: '250 Headshots' },
];

export const SECONDARIES = [
  'SPAS-12',
  'Desert Eagle',
  'G18',
  'M93 Raffica',
  'AA-12',
];

export const SECONDARY_SPECS = {
  'SPAS-12': { slug: 'spas12', weaponClass: 'Shotgun' },
  'Desert Eagle': { slug: 'deagle', weaponClass: 'Handgun' },
  G18: { slug: 'g18', weaponClass: 'Machine Pistol' },
  'M93 Raffica': { slug: 'm93', weaponClass: 'Burst Pistol' },
  'AA-12': { slug: 'aa12', weaponClass: 'Auto Shotgun' },
};

export const SECONDARY_CLASSES = {
  'SPAS-12': 'Shotgun',
  'Desert Eagle': 'Handgun',
  G18: 'Machine Pistol',
  'M93 Raffica': 'Burst Pistol',
  'AA-12': 'Auto Shotgun',
};

const SHOTGUN_ATTACHMENTS = ['None', 'Grip', 'Red Dot Sight', 'Silencer', 'FMJ', 'Extended Mags', 'Holographic'];
const MACHINE_PISTOL_ATTACHMENTS = ['None', 'Akimbo', 'Silencer', 'FMJ', 'Extended Mags', 'Red Dot Sight', 'Holographic'];

export const SECONDARY_ATTACHMENTS_BY_WEAPON = {
  'SPAS-12': SHOTGUN_ATTACHMENTS,
  'AA-12': SHOTGUN_ATTACHMENTS,
  G18: MACHINE_PISTOL_ATTACHMENTS,
  'M93 Raffica': MACHINE_PISTOL_ATTACHMENTS,
  'Desert Eagle': ['None', 'Akimbo', 'Tactical Knife', 'FMJ'],
};

export const SECONDARY_ATTACHMENT_SPECS = {
  None: { summary: 'Stock' },
  Grip: { summary: '+ACC · Recoil' },
  Akimbo: { summary: 'Dual Wield' },
  'Tactical Knife': { summary: 'Fast Melee' },
  Silencer: { summary: 'Stealth' },
  FMJ: { summary: '+DMG' },
  'Extended Mags': { summary: '+Ammo' },
  'Red Dot Sight': { summary: '+ACC' },
  Holographic: { summary: '+ACC / +DMG' },
};

export const EQUIPMENT_OPTIONS = [
  'Semtex',
  'Frag',
  'Throwing Knife',
  'Claymore',
];

export const SPECIAL_GRENADE_OPTIONS = [
  'Flashbang x2',
  'Stun Grenade x2',
  'Smoke Grenade x1',
];

export const DEATHSTREAK_OPTIONS = [
  { id: 'Copycat', kills: 4, desc: 'Copy killer’s class during killcam.' },
  { id: 'Painkiller', kills: 3, desc: 'Big health boost for 10s on spawn.' },
  { id: 'Martyrdom', kills: 4, desc: 'Drop a live frag grenade on death.' },
  { id: 'Final Stand', kills: 4, desc: 'Crawl with your primary before death.' },
];

export const DEATHSTREAK_IDS = DEATHSTREAK_OPTIONS.map((d) => d.id);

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
    proField: 'perk1Pro',
    slotLabel: 'Perk 1',
    tier: 'blue',
    options: [
      { id: 'Sleight of Hand', desc: 'Faster reload', proDesc: 'Faster aiming down sights' },
      { id: 'Marathon', desc: 'Unlimited sprint', proDesc: 'Climb obstacles faster' },
      { id: 'Scavenger', desc: 'Resupply ammo', proDesc: 'Extra starting magazines' },
      { id: 'Bling', desc: 'Dual attachments', proDesc: 'Dual secondary attachments' },
    ],
  },
  {
    field: 'perk2',
    proField: 'perk2Pro',
    slotLabel: 'Perk 2',
    tier: 'red',
    options: [
      { id: 'Stopping Power', desc: '+Bullet damage', proDesc: '+Damage vs air support' },
      { id: 'Cold-Blooded', desc: 'Stealth vs air', proDesc: 'No red crosshair or name' },
      { id: 'Lightweight', desc: 'Faster sprint', proDesc: 'Quick aim after sprint' },
      { id: 'Hardline', desc: '-1 killstreak', proDesc: '-1 deathstreak required' },
    ],
  },
  {
    field: 'perk3',
    proField: 'perk3Pro',
    slotLabel: 'Perk 3',
    tier: 'gold',
    options: [
      { id: 'Commando', desc: 'Melee lunge', proDesc: 'No falling damage' },
      { id: 'Ninja', desc: 'Silent steps', proDesc: 'Invisible to heartbeat' },
      { id: 'Steady Aim', desc: 'Tighter hipfire', proDesc: 'Hold breath longer' },
      { id: 'SitRep', desc: 'Spot explosives', proDesc: 'Louder enemy footsteps' },
    ],
  },
];

export function getPrimaryWeaponSpec(weaponName) {
  return PRIMARY_WEAPON_SPECS[weaponName] || PRIMARY_WEAPON_SPECS.ACR;
}

export function getSecondaryWeaponSpec(weaponName) {
  return SECONDARY_SPECS[weaponName] || SECONDARY_SPECS['SPAS-12'];
}

export function getSecondaryAttachments(weaponName) {
  return SECONDARY_ATTACHMENTS_BY_WEAPON[weaponName] || ['None'];
}

export function getAttachmentSpec(attachmentName) {
  return ATTACHMENT_SPECS[attachmentName] || { summary: '', deltas: {} };
}

export function getWeaponCamo(camoId) {
  return WEAPON_CAMOS.find((c) => c.id === camoId) || WEAPON_CAMOS[0];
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
    camo: 'default',
    secondary: 'SPAS-12',
    secondaryAttachment: 'Grip',
    equipment: 'Semtex',
    specialGrenade: 'Flashbang x2',
    deathstreak: 'Painkiller',
    perk1: 'Sleight of Hand',
    perk2: 'Stopping Power',
    perk3: 'Commando',
    perk1Pro: false,
    perk2Pro: false,
    perk3Pro: false,
  },
  {
    name: 'Sniper',
    primary: 'Intervention',
    attachment: 'FMJ',
    camo: 'fall',
    secondary: 'Desert Eagle',
    secondaryAttachment: 'Tactical Knife',
    equipment: 'Throwing Knife',
    specialGrenade: 'Stun Grenade x2',
    deathstreak: 'Copycat',
    perk1: 'Sleight of Hand',
    perk2: 'Stopping Power',
    perk3: 'Steady Aim',
    perk1Pro: false,
    perk2Pro: false,
    perk3Pro: false,
  },
  {
    name: 'SMG Rush',
    primary: 'UMP45',
    attachment: 'Silencer',
    camo: 'blue-tiger',
    secondary: 'G18',
    secondaryAttachment: 'Akimbo',
    equipment: 'Semtex',
    specialGrenade: 'Stun Grenade x2',
    deathstreak: 'Painkiller',
    perk1: 'Marathon',
    perk2: 'Lightweight',
    perk3: 'Ninja',
    perk1Pro: false,
    perk2Pro: false,
    perk3Pro: false,
  },
  {
    name: 'Heavy',
    primary: 'SCAR-H',
    attachment: 'Extended Mags',
    camo: 'woodland',
    secondary: 'AA-12',
    secondaryAttachment: 'Extended Mags',
    equipment: 'Claymore',
    specialGrenade: 'Smoke Grenade x1',
    deathstreak: 'Martyrdom',
    perk1: 'Scavenger',
    perk2: 'Stopping Power',
    perk3: 'SitRep',
    perk1Pro: false,
    perk2Pro: false,
    perk3Pro: false,
  },
  {
    name: 'Stealth',
    primary: 'FAMAS',
    attachment: 'Silencer',
    camo: 'urban',
    secondary: 'M93 Raffica',
    secondaryAttachment: 'Akimbo',
    equipment: 'Frag',
    specialGrenade: 'Flashbang x2',
    deathstreak: 'Final Stand',
    perk1: 'Bling',
    perk2: 'Cold-Blooded',
    perk3: 'Ninja',
    perk1Pro: false,
    perk2Pro: false,
    perk3Pro: false,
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
  { id: 'ac130-above', label: 'AC-130 ABOVE', theme: 'ac130' },
  { id: 'intervention', label: 'INTERVENTION', theme: 'intervention' },
  { id: 'ghost-141', label: 'GHOST 141', theme: 'ghost141' },
  { id: 'prestige-master', label: 'PRESTIGE MASTER', theme: 'prestige' },
  { id: 'all-pro', label: 'ALL PRO', theme: 'allpro' },
  { id: 'tetris-friends', label: 'TETRIS FRIENDS', theme: 'tetris' },
  { id: 'joint-ops', label: 'JOINT OPS', theme: 'jointops' },
  { id: 'blunt-trauma', label: 'BLUNT TRAUMA', theme: 'blunt' },
  { id: 'gold-deagle', label: 'GOLD DEAGLE', theme: 'golddeagle' },
  { id: 'spinning-10th', label: 'SPINNING 10TH', theme: 'spinning10th' },
];

export const CALLSIGN_EMBLEMS = [
  { id: 'spinning-10th', label: 'Spinning 10th' },
  { id: 'ghost-mask', label: 'Ghost Mask' },
  { id: 'gold-deagle', label: 'Gold Deagle' },
  { id: 'claymore', label: 'Claymore' },
  { id: 'riot-shield', label: 'Riot Shield' },
  { id: 'c4', label: 'C4 Pack' },
  { id: 'heartbeat', label: 'Heartbeat Sensor' },
  { id: 'nuke-badge', label: 'Tactical Nuke' },
  { id: 'skull', label: 'Skull' },
  { id: 'crosshair', label: 'Crosshair' },
  { id: 'wings', label: 'Wings' },
  { id: 'star', label: 'Star' },
  { id: 'shield', label: 'Shield' },
  { id: 'radiation', label: 'Radiation' },
  { id: 'helicopter', label: 'Helicopter' },
  { id: 'lightning', label: 'Lightning' },
  { id: 'prestige-skull', label: '10th Prestige Skull' },
  { id: 'ac130-gunship', label: 'AC-130 Gunship' },
  { id: 'crossed-knives', label: 'Crossed Knives' },
  { id: 'harrier-jet', label: 'Harrier Jet' },
  { id: 'hitmarker', label: 'Hitmarker' },
  { id: 'juggernaut', label: 'Juggernaut' },
  { id: 'throwing-knife', label: 'Bankshot' },
];

export const TETRIS_AVATAR_RE = /^tf:([1-9][0-9]{0,2}\.gif)$/;

export function isTetrisAvatarEmblem(id) {
  return typeof id === 'string' && TETRIS_AVATAR_RE.test(id);
}

export function tetrisAvatarFilename(id) {
  if (typeof id !== 'string') return null;
  const match = TETRIS_AVATAR_RE.exec(id);
  return match ? match[1] : null;
}

export function makeTetrisAvatarEmblem(filename) {
  const clean = String(filename || '').trim();
  const candidate = `tf:${clean}`;
  return TETRIS_AVATAR_RE.test(candidate) ? candidate : null;
}

export const DEFAULT_CALLSIGN = {
  clanTag: '',
  titleId: 'task-force',
  emblemId: 'skull',
  emblemCustomized: false,
};

export const PRESTIGE_LEVELS = [
  { level: 0, label: 'Commander', shortLabel: 'CMD' },
  { level: 1, label: '1st Prestige', shortLabel: 'P1' },
  { level: 2, label: '2nd Prestige', shortLabel: 'P2' },
  { level: 3, label: '3rd Prestige', shortLabel: 'P3' },
  { level: 4, label: '4th Prestige', shortLabel: 'P4' },
  { level: 5, label: '5th Prestige', shortLabel: 'P5' },
  { level: 6, label: '6th Prestige', shortLabel: 'P6' },
  { level: 7, label: '7th Prestige', shortLabel: 'P7' },
  { level: 8, label: '8th Prestige', shortLabel: 'P8' },
  { level: 9, label: '9th Prestige', shortLabel: 'P9' },
  { level: 10, label: '10th Prestige', shortLabel: 'P10' },
];

export const DEFAULT_BARRACKS = {
  prestige: 0,
  rank: 70,
  xp: 2516000,
  matchesLaunched: 0,
  mapsPlayed: [],
  lastMap: '',
};

const RANK_TITLES = [
  [1, 'Private'],
  [4, 'Private First Class'],
  [7, 'Specialist'],
  [10, 'Corporal'],
  [15, 'Sergeant'],
  [21, 'Staff Sergeant'],
  [27, 'Sergeant First Class'],
  [33, 'Master Sergeant'],
  [39, 'Second Lieutenant'],
  [45, 'First Lieutenant'],
  [51, 'Captain'],
  [57, 'Major'],
  [61, 'Lieutenant Colonel'],
  [65, 'Colonel'],
  [68, 'Brigadier General'],
  [70, 'Commander'],
];

export function getRankTitle(rank) {
  const safe = Math.max(1, Math.min(70, Math.trunc(Number(rank) || 70)));
  let title = 'Private';
  for (const [minRank, label] of RANK_TITLES) {
    if (safe >= minRank) title = label;
  }
  return title;
}

export function getPrestigeInfo(prestige) {
  const safe = Math.max(0, Math.min(10, Math.trunc(Number(prestige) || 0)));
  return PRESTIGE_LEVELS[safe] || PRESTIGE_LEVELS[0];
}

export function getRankXpProgress(rank, xp) {
  const safeRank = Math.max(1, Math.min(70, Math.trunc(Number(rank) || 70)));
  if (safeRank >= 70) {
    return { pct: 100, current: 2516000, next: 2516000, label: 'MAX LV 70' };
  }
  const perLevel = 35000;
  const safeXp = Math.max(0, Math.trunc(Number(xp) || 0));
  const intoLevel = safeXp % perLevel;
  const pct = Math.max(6, Math.min(99, Math.round((intoLevel / perLevel) * 100)));
  return {
    pct,
    current: intoLevel,
    next: perLevel,
    label: `${intoLevel.toLocaleString()} / ${perLevel.toLocaleString()} XP`,
  };
}

export function computeBarracksAccolades(loadout) {
  const barracks = loadout?.barracks || DEFAULT_BARRACKS;
  const classes = Array.isArray(loadout?.classes) ? loadout.classes : DEFAULT_CLASSES;
  const streaks = Array.isArray(loadout?.killstreaks) ? loadout.killstreaks : DEFAULT_KILLSTREAKS;
  const mapsPlayed = Array.isArray(barracks.mapsPlayed) ? barracks.mapsPlayed : [];
  const hasArmoryCustomization = classes.some(
    (cls, idx) =>
      cls.camo !== (DEFAULT_CLASSES[idx]?.camo || 'default')
      || cls.perk1Pro
      || cls.perk2Pro
      || cls.perk3Pro,
  );

  return [
    {
      id: 'rust-veteran',
      label: '1v1 Rust Veteran',
      desc: 'Launch a match on Rust.',
      unlocked: mapsPlayed.includes('mp_rust'),
      progress: mapsPlayed.includes('mp_rust') ? 'Unlocked' : 'Play Rust once',
    },
    {
      id: 'armory-master',
      label: 'Armory Master',
      desc: 'Equip a custom weapon camo or Pro Perk.',
      unlocked: hasArmoryCustomization,
      progress: hasArmoryCustomization ? 'Unlocked' : 'Customize camo or Pro Perk',
    },
    {
      id: 'nuke-ready',
      label: 'Nuke Ready',
      desc: 'Equip the 25-kill Tactical Nuke killstreak.',
      unlocked: streaks.includes('nuke'),
      progress: streaks.includes('nuke') ? 'Equipped' : 'Equip Tactical Nuke',
    },
    {
      id: 'squad-host',
      label: 'Squad Host',
      desc: 'Launch at least one MW2 match from the lobby.',
      unlocked: barracks.matchesLaunched >= 1,
      progress: `${barracks.matchesLaunched} / 1 launched`,
    },
    {
      id: 'world-tour',
      label: 'World Tour',
      desc: 'Deploy on 3 or more distinct MW2 maps.',
      unlocked: mapsPlayed.length >= 3,
      progress: `${mapsPlayed.length} / 3 maps`,
    },
    {
      id: 'prestige-legend',
      label: 'Prestige Mode',
      desc: 'Reach 1st Prestige or higher in Barracks.',
      unlocked: barracks.prestige >= 1,
      progress: barracks.prestige >= 1 ? getPrestigeInfo(barracks.prestige).label : 'Prestige 0',
    },
  ];
}

export function recordLaunchedMatch(loadout, mapId) {
  const base = normalizeMw2Loadout(loadout);
  const prev = base.barracks;
  const cleanMap = typeof mapId === 'string' && mapId.trim() ? mapId.trim() : '';
  const mapsPlayed = cleanMap && !prev.mapsPlayed.includes(cleanMap)
    ? [...prev.mapsPlayed, cleanMap].slice(0, 16)
    : prev.mapsPlayed;
  const gainedXp = 7500;
  const nextXp = Math.min(2516000, prev.xp + gainedXp);
  const nextRank = prev.rank < 70
    ? Math.min(70, prev.rank + (Math.floor((prev.xp + gainedXp) / 35000) > Math.floor(prev.xp / 35000) ? 1 : 0))
    : 70;
  return {
    ...base,
    barracks: {
      ...prev,
      rank: nextRank,
      xp: nextXp,
      matchesLaunched: prev.matchesLaunched + 1,
      mapsPlayed,
      lastMap: cleanMap || prev.lastMap,
    },
  };
}

const VALID_CAMO_IDS = new Set(WEAPON_CAMOS.map((c) => c.id));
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
    barracks: { ...DEFAULT_BARRACKS, mapsPlayed: [] },
  };
}

export function normalizeMw2Loadout(raw) {
  const base = defaultMw2Loadout();
  if (!raw || typeof raw !== 'object') return base;

  const classes = DEFAULT_CLASSES.map((fallback, idx) => {
    const item = Array.isArray(raw.classes) ? raw.classes[idx] : null;
    if (!item || typeof item !== 'object') return { ...fallback };
    const secondary = pickValid(item.secondary, SECONDARIES, fallback.secondary);
    const cleanName = typeof item.name === 'string' ? item.name.slice(0, 18) : fallback.name;
    return {
      name: cleanName,
      primary: pickValid(item.primary, PRIMARY_WEAPONS, fallback.primary),
      attachment: pickValid(item.attachment, ATTACHMENTS, fallback.attachment),
      camo: VALID_CAMO_IDS.has(item.camo) ? item.camo : fallback.camo,
      secondary,
      secondaryAttachment: pickValid(item.secondaryAttachment, getSecondaryAttachments(secondary), 'None'),
      equipment: pickValid(item.equipment, EQUIPMENT_OPTIONS, fallback.equipment),
      specialGrenade: pickValid(item.specialGrenade, SPECIAL_GRENADE_OPTIONS, fallback.specialGrenade),
      deathstreak: pickValid(item.deathstreak, DEATHSTREAK_IDS, fallback.deathstreak),
      perk1: pickValid(item.perk1, PERK_1_OPTIONS, fallback.perk1),
      perk2: pickValid(item.perk2, PERK_2_OPTIONS, fallback.perk2),
      perk3: pickValid(item.perk3, PERK_3_OPTIONS, fallback.perk3),
      perk1Pro: Boolean(item.perk1Pro),
      perk2Pro: Boolean(item.perk2Pro),
      perk3Pro: Boolean(item.perk3Pro),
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
  const rawEmblem = rawCallsign.emblemId;
  const isValidEmblem = VALID_EMBLEM_IDS.has(rawEmblem) || isTetrisAvatarEmblem(rawEmblem);
  const emblemId = isValidEmblem ? rawEmblem : DEFAULT_CALLSIGN.emblemId;
  const emblemCustomized = typeof rawCallsign.emblemCustomized === 'boolean'
    ? (isValidEmblem ? rawCallsign.emblemCustomized : false)
    : (isValidEmblem && emblemId !== DEFAULT_CALLSIGN.emblemId);
  const callsign = {
    clanTag: sanitizeClanTag(rawCallsign.clanTag),
    titleId: VALID_TITLE_IDS.has(rawCallsign.titleId) ? rawCallsign.titleId : DEFAULT_CALLSIGN.titleId,
    emblemId,
    emblemCustomized,
  };

  const rawBarracks = raw.barracks && typeof raw.barracks === 'object' ? raw.barracks : {};
  const prestige = Number.isInteger(rawBarracks.prestige)
    ? Math.max(0, Math.min(10, rawBarracks.prestige))
    : DEFAULT_BARRACKS.prestige;
  const rank = Number.isInteger(rawBarracks.rank)
    ? Math.max(1, Math.min(70, rawBarracks.rank))
    : DEFAULT_BARRACKS.rank;
  const xp = typeof rawBarracks.xp === 'number' && Number.isFinite(rawBarracks.xp)
    ? Math.max(0, Math.min(2516000, Math.trunc(rawBarracks.xp)))
    : DEFAULT_BARRACKS.xp;
  const matchesLaunched = typeof rawBarracks.matchesLaunched === 'number' && Number.isFinite(rawBarracks.matchesLaunched)
    ? Math.max(0, Math.trunc(rawBarracks.matchesLaunched))
    : 0;
  const mapsPlayed = Array.isArray(rawBarracks.mapsPlayed)
    ? [...new Set(rawBarracks.mapsPlayed.filter((m) => typeof m === 'string' && /^mp_[a-z0-9_]{1,29}$/.test(m)))].slice(0, 16)
    : [];
  const lastMap = typeof rawBarracks.lastMap === 'string' && /^mp_[a-z0-9_]{1,29}$/.test(rawBarracks.lastMap)
    ? rawBarracks.lastMap
    : '';

  const barracks = {
    prestige,
    rank,
    xp,
    matchesLaunched,
    mapsPlayed,
    lastMap,
  };

  return { activeClassIndex, classes, killstreaks, callsign, barracks };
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
  if (isTetrisAvatarEmblem(emblemId)) {
    const file = tetrisAvatarFilename(emblemId);
    return { id: emblemId, label: `Tetris Avatar ${file.replace(/\.gif$/i, '')}` };
  }
  return CALLSIGN_EMBLEMS.find((e) => e.id === emblemId) || CALLSIGN_EMBLEMS.find((e) => e.id === DEFAULT_CALLSIGN.emblemId) || CALLSIGN_EMBLEMS[0];
}

// The same names and order as Bot Warfare's botnames.txt.
export const MW2_BOT_PERSONA_NAMES = [
  'Ghost_141',
  'Soap_MacTavish',
  'Capt_Price',
  'Makarov_RU',
  'Yuri_Spetsnaz',
  'Viktor_Z',
  'Roach_TF141',
  'Gaz_SAS',
  'Shepherd_6',
  'Nikolai_RU',
  'Frost_Delta',
  'Sandman_01',
  'Grinch_TF',
  'Truck_TF',
  'Ozone_141',
  'Archer_TF',
  'Toad_TF',
];

const ENGINE_PRIMARY_SLUGS = {
  ACR: 'masada',
  Intervention: 'cheytac',
  UMP45: 'ump45',
  'SCAR-H': 'scar',
  FAMAS: 'famas',
  M4A1: 'm4',
  'TAR-21': 'tavor',
  MP5K: 'mp5k',
};

const ENGINE_ATTACHMENT_SLUGS = {
  'Red Dot Sight': 'reflex',
  FMJ: 'fmj',
  Silencer: 'silencer',
  'Extended Mags': 'xmags',
  Thermal: 'thermal',
  Holographic: 'eotech',
};

const ENGINE_CAMO_SLUGS = {
  default: 'none',
  woodland: 'woodland',
  desert: 'desert',
  arctic: 'arctic',
  digital: 'digital',
  urban: 'urban',
  'blue-tiger': 'blue_tiger',
  'red-tiger': 'red_tiger',
  fall: 'orange_fall',
};

const ENGINE_SECONDARY_SLUGS = {
  'SPAS-12': 'spas12',
  'Desert Eagle': 'deserteagle',
  G18: 'glock',
  'M93 Raffica': 'beretta393',
  'AA-12': 'aa12',
};

const ENGINE_SECONDARY_ATTACHMENT_SLUGS = {
  None: 'none',
  Grip: 'grip',
  Akimbo: 'akimbo',
  'Tactical Knife': 'tactical',
  'Red Dot Sight': 'reflex',
  Silencer: 'silencer',
  FMJ: 'fmj',
  'Extended Mags': 'xmags',
  Holographic: 'eotech',
};

const ENGINE_LETHAL_SLUGS = {
  Semtex: 'semtex_mp',
  Frag: 'frag_grenade_mp',
  'Throwing Knife': 'throwingknife_mp',
  Claymore: 'claymore_mp',
};

const ENGINE_TACTICAL_SLUGS = {
  'Flashbang x2': 'flash_grenade',
  'Stun Grenade x2': 'concussion_grenade',
  'Smoke Grenade x1': 'smoke_grenade',
};

const ENGINE_PERK1_SLUGS = {
  'Sleight of Hand': 'specialty_fastreload',
  Marathon: 'specialty_marathon',
  Scavenger: 'specialty_scavenger',
  Bling: 'specialty_bling',
};

const ENGINE_PERK2_SLUGS = {
  'Stopping Power': 'specialty_bulletdamage',
  'Cold-Blooded': 'specialty_coldblooded',
  Lightweight: 'specialty_lightweight',
  Hardline: 'specialty_hardline',
};

const ENGINE_PERK3_SLUGS = {
  Commando: 'specialty_extendedmelee',
  Ninja: 'specialty_heartbreaker',
  'Steady Aim': 'specialty_bulletaccuracy',
  SitRep: 'specialty_detectexplosive',
};

const ENGINE_DEATHSTREAK_SLUGS = {
  Copycat: 'specialty_copycat',
  Painkiller: 'specialty_combathigh',
  Martyrdom: 'specialty_grenadepulldeath',
  'Final Stand': 'specialty_finalstand',
};

const ENGINE_KILLSTREAK_SLUGS = {
  uav: 'uav',
  care_package: 'airdrop',
  predator: 'predator_missile',
  airstrike: 'precision_airstrike',
  harrier: 'harrier_airstrike',
  airdrop: 'airdrop_mega',
  pavelow: 'helicopter_flares',
  chopper: 'helicopter_minigun',
  ac130: 'ac130',
  nuke: 'nuke',
};

function sanitizeEngineClassName(raw, fallbackIndex) {
  const cleaned = String(raw || '')
    .replace(/[^A-Za-z0-9 _-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 15)
    .trim();
  return cleaned || `Class ${fallbackIndex + 1}`;
}

function serializeEngineClass(normalized, classIndex) {
  const cls = normalized.classes[classIndex] || DEFAULT_CLASSES[0];
  const streaks = sortedKillstreaks(normalized.killstreaks)
    .map((s) => ENGINE_KILLSTREAK_SLUGS[s.id] || 'none');
  while (streaks.length < 3) streaks.push('none');

  const name = sanitizeEngineClassName(cls.name, classIndex);
  const primary = ENGINE_PRIMARY_SLUGS[cls.primary] || 'masada';
  const attach1 = ENGINE_ATTACHMENT_SLUGS[cls.attachment] || 'none';
  const attach2 = 'none';
  const camo = ENGINE_CAMO_SLUGS[cls.camo] || 'none';
  const secondary = ENGINE_SECONDARY_SLUGS[cls.secondary] || 'spas12';
  const sattach1 = ENGINE_SECONDARY_ATTACHMENT_SLUGS[cls.secondaryAttachment] || 'none';
  const sattach2 = 'none';
  const scamo = 'none';
  const lethal = ENGINE_LETHAL_SLUGS[cls.equipment] || 'semtex_mp';
  const tactical = ENGINE_TACTICAL_SLUGS[cls.specialGrenade] || 'flash_grenade';
  const perk1 = ENGINE_PERK1_SLUGS[cls.perk1] || 'specialty_fastreload';
  const perk2 = ENGINE_PERK2_SLUGS[cls.perk2] || 'specialty_bulletdamage';
  const perk3 = ENGINE_PERK3_SLUGS[cls.perk3] || 'specialty_extendedmelee';
  const deathstreak = ENGINE_DEATHSTREAK_SLUGS[cls.deathstreak] || 'specialty_combathigh';
  const prestige = Math.max(0, Math.min(10, Math.trunc(Number(normalized.barracks?.prestige) || 0)));

  return [
    name,
    primary,
    attach1,
    attach2,
    camo,
    secondary,
    sattach1,
    sattach2,
    scamo,
    lethal,
    tactical,
    perk1,
    perk2,
    perk3,
    deathstreak,
    streaks[0],
    streaks[1],
    streaks[2],
    String(prestige),
  ].join(',');
}

export function serializeMw2EngineLoadout(loadout) {
  const normalized = normalizeMw2Loadout(loadout);
  return serializeEngineClass(normalized, normalized.activeClassIndex);
}

/** Every Lobby class for MW2's customClasses 0..4, in slot order. */
export function serializeMw2EngineAllClasses(loadout) {
  const normalized = normalizeMw2Loadout(loadout);
  return normalized.classes.map((_, classIndex) => serializeEngineClass(normalized, classIndex)).join(';');
}

export function summarizeClass(cls, index) {
  if (!cls) return '';
  const trimmed = String(cls.name || '').trim();
  const slotLabel = trimmed && trimmed !== `Class ${index + 1}`
    ? `Class ${index + 1} (${trimmed})`
    : `Class ${index + 1}`;
  const p1 = cls.perk1Pro ? `${cls.perk1} Pro` : cls.perk1;
  const p2 = cls.perk2Pro ? `${cls.perk2} Pro` : cls.perk2;
  const p3 = cls.perk3Pro ? `${cls.perk3} Pro` : cls.perk3;
  return `${slotLabel} · ${cls.primary} / ${p1} / ${p2} / ${p3}`;
}
