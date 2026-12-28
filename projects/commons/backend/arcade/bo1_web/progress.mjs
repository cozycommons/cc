const PROGRESS_FILE = 'save/progress.bin';
const SIZE = 39272;
const VERSION = 104;
const DATA = 320;

const CLASSES = 5708;
const PRESTIGE_CLASSES = CLASSES + 1433;
const CLASS_BITS = 280;
const STREAKS = [CLASSES + 1409, CLASSES + 1417, CLASSES + 1425];
const NO_STREAK = 192;
const ITEMS = 70532;
const ITEM_BITS = 671;
const OWNED = 4;
const ITEM_KILLS = 417;
const POINTS = 288072;
const SPENT = 288328;
const PRESTIGE = 296360;
const XP = 296424;
const KILLS = 290824;
const DEATHS = 288360;
const WINS = 297384;
const LOSSES = 292264;
const TIES = 296872;
// The game's own after action report on the last match it finished.
const REPORT = {
  streak: 288, headshots: 416, matchBonus: 448, nemesisKilledYou: 480, nemesisKills: 496, nemesisName: 512,
};
const NAME_SIZE = 32;
const CLAN_TAG = /^\[[^\]]*\]/;
const STATS = 287464;
const SCORE = 296584;
const COMPLETED = 292520;
// Lifetime counts by position. The game files the headshot medal under two names.
const MEDALS = [
  [[183], 'First Blood', 'star'], [[187, 188], 'Headshot', 'sight'], [[192], 'Longshot', 'sight'], [[195], 'One Shot, One Kill', 'sight'],
  [[181], 'Double Kill', 'skull'], [[224], 'Triple Kill', 'skull'], [[193], 'Multi Kill', 'skull'], [[167], 'Backstabber', 'blade'],
  [[170], 'Scalper', 'blade'], [[222], 'Skewer', 'blade'], [[168], 'Bank Shot', 'blade'], [[223], 'Stuck', 'bomb'], [[182], 'Execution', 'skull'],
  [[196], 'Payback', 'skull'], [[166], 'Avenger', 'skull'], [[198], 'Rescuer', 'cross'], [[171], 'Buzz Kill', 'skull'], [[172], 'Comeback', 'star'],
  [[161], 'Afterlife', 'skull'], [[164], 'Assisted Suicide', 'skull'], [[190], 'Above and Beyond', 'star'], [[165], 'Assist', 'cross'],
  [[184], 'Flag Capture', 'flag'], [[185], 'Flag Return', 'flag'], [[186], 'Flag Runner', 'flag'], [[197], 'Position Secure', 'flag'],
  [[194], 'Offense', 'flag'], [[173], 'Defense', 'flag'], [[169], 'Bomber', 'bomb'], [[163], 'Anti-Bomber', 'bomb'], [[189], 'Hero', 'bomb'],
  [[200], 'Saboteur', 'bomb'], [[180], 'Spy Plane destroyed', 'plane'], [[174], 'Counter-Spy Plane destroyed', 'plane'],
  [[175, 176], 'Helicopter destroyed', 'plane'], [[162], 'Aircraft Assist', 'plane'], [[177], 'Off The Air', 'bomb'], [[178], 'Road Rage', 'bomb'],
  [[179], 'Turret Kill', 'bomb'], [[191], 'Hijacker', 'cross'], [[201], 'Share Package', 'cross'], [[199], 'Revive', 'cross'],
];
const ANY_WEAPON_ATTACHMENTS = 297512;
const WEAPONS = 301982;
const WEAPON_BITS = 143;
const WEAPON_ATTACHMENTS = 35;
const WEAPON_LOOKS = 71;

const FIELDS = {
  body: 0, equipment: 16, face_color: 24, face: 32, lethal: 112, tactical: 248, perk1: 256, perk2: 264, perk3: 272,
  primary: 48, primary_bottom: 64, primary_muzzle: 72, primary_top: 80, primary_trigger: 88, primary_camo: 96,
  primary_emblem: 104, primary_lens: 120, primary_reticle: 128, primary_reticle_color: 136, primary_tag: 144,
  secondary: 152, secondary_bottom: 168, secondary_muzzle: 176, secondary_top: 184, secondary_trigger: 192, secondary_camo: 200,
  secondary_emblem: 208, secondary_lens: 216, secondary_reticle: 224, secondary_reticle_color: 232, secondary_tag: 240,
};
const POINTS_ON_GUN = ['top', 'bottom', 'muzzle', 'trigger'];
const GUN_LOOKS = ['camo', 'emblem', 'lens', 'reticle', 'reticle_color', 'tag'];

const XP_PER_LEVEL = [
  300, 900, 1500, 2100, 2700, 3400, 4100, 4800, 5500, 6200, 7100, 8000, 8900, 9800, 10700, 11800, 12900, 14000, 15100,
  16200, 17400, 18600, 19800, 21000, 22200, 23500, 24800, 26100, 27400, 28700, 30100, 31500, 32900, 34300, 35700, 37200,
  38700, 40200, 41700, 43200, 44800, 46400, 48000, 49600, 51200, 52900, 54600, 56300, 58000,
];
export const MAX_LEVEL = XP_PER_LEVEL.length + 1;
const MAX_PRESTIGE = 15;
const FULL_XP = 1262500;
export const CLASS_LEVEL = 4;
export const STREAK_LEVEL = 10;
const PRO_COST = 3000;
const WARLORD = 168;

const SCOPED = 'extclip acog ir silencer vzoom';
const RIFLE = 'extclip dualclip acog elbit reflex mk ft ir silencer gl';
const PISTOL = 'upgradesight extclip dw silencer';
const CLASSIFIED = 0;
const GUNS = [
  [15, 'MP5K', 'Submachine guns', 1, 0, 'extclip acog elbit reflex silencer rf'],
  [18, 'Skorpion', 'Submachine guns', 7, 2000, 'extclip grip dw silencer rf'],
  [14, 'MAC11', 'Submachine guns', 11, 2000, 'extclip elbit reflex grip dw silencer rf'],
  [12, 'AK74u', 'Submachine guns', 17, 2000, 'extclip dualclip acog elbit reflex grip silencer gl rf'],
  [20, 'Uzi', 'Submachine guns', 23, 2000, 'extclip acog elbit reflex grip silencer rf'],
  [17, 'PM63', 'Submachine guns', 29, 2000, 'extclip grip dw rf'],
  [16, 'MPL', 'Submachine guns', 35, 2000, 'dualclip acog elbit reflex grip silencer rf'],
  [19, 'Spectre', 'Submachine guns', 41, 2000, 'extclip acog elbit reflex grip silencer rf'],
  [13, 'Kiparis', 'Submachine guns', CLASSIFIED, 2000, 'extclip acog elbit reflex grip dw silencer rf'],
  [35, 'M16', 'Assault rifles', 1, 0, RIFLE],
  [29, 'Enfield', 'Assault rifles', 5, 2000, RIFLE],
  [34, 'M14', 'Assault rifles', 9, 2000, 'extclip acog elbit reflex grip mk ft ir silencer gl'],
  [30, 'Famas', 'Assault rifles', 14, 2000, RIFLE],
  [33, 'Galil', 'Assault rifles', 20, 2000, RIFLE],
  [27, 'AUG', 'Assault rifles', 26, 2000, RIFLE],
  [31, 'FN FAL', 'Assault rifles', 32, 2000, RIFLE],
  [26, 'AK47', 'Assault rifles', 38, 2000, RIFLE],
  [28, 'Commando', 'Assault rifles', 44, 2000, RIFLE],
  [32, 'G11', 'Assault rifles', CLASSIFIED, 2000, 'lps vzoom'],
  [49, 'Olympia', 'Shotguns', 1, 0, ''],
  [48, 'Stakeout', 'Shotguns', 8, 2000, 'grip'],
  [50, 'SPAS-12', 'Shotguns', 24, 2000, 'silencer'],
  [47, 'HS10', 'Shotguns', CLASSIFIED, 2000, 'dw'],
  [37, 'HK21', 'Light machine guns', 1, 0, 'extclip acog elbit reflex ir'],
  [39, 'RPK', 'Light machine guns', 6, 2000, 'extclip dualclip acog elbit reflex ir'],
  [38, 'M60', 'Light machine guns', 21, 2000, 'extclip acog elbit reflex grip ir'],
  [40, 'Stoner63', 'Light machine guns', CLASSIFIED, 2000, 'acog elbit extclip ir reflex'],
  [42, 'Dragunov', 'Sniper rifles', 1, 0, SCOPED],
  [45, 'WA2000', 'Sniper rifles', 10, 2000, SCOPED],
  [43, 'L96A1', 'Sniper rifles', 27, 2000, SCOPED],
  [44, 'PSG1', 'Sniper rifles', CLASSIFIED, 2000, SCOPED],
  [1, 'ASP', 'Pistols', 1, 0, 'dw'],
  [3, 'M1911', 'Pistols', 1, 0, PISTOL],
  [4, 'Makarov', 'Pistols', 1, 0, PISTOL],
  [5, 'Python', 'Pistols', 18, 1500, 'acog snub speed dw'],
  [2, 'CZ75', 'Pistols', CLASSIFIED, 1500, `${PISTOL} auto`],
  [53, 'M72 LAW', 'Launchers', 1, 0, ''],
  [54, 'RPG', 'Launchers', 12, 2000, ''],
  [55, 'Strela-3', 'Launchers', 30, 2000, ''],
  [57, 'China Lake', 'Launchers', 48, 2000, ''],
  [62, 'Ballistic Knife', 'Special', 15, 1500, ''],
  [56, 'Crossbow', 'Special', 33, 2000, ''],
].map(([id, label, group, level, cost, fits]) => ({ id, label, group, level, cost, fits: fits ? fits.split(' ') : [] }));
const SECONDARY_GROUPS = new Set(['Pistols', 'Launchers', 'Special']);

const PAIRS = {
  sight: 'dualclip extclip grip rf silencer',
  silencer: 'acog dualclip elbit extclip grip ir reflex rf upgradesight vzoom',
};
const ATTACHMENTS = Object.fromEntries([
  ['reflex', 'Reflex Sight', 'top', 1000, PAIRS.sight],
  ['elbit', 'Red Dot Sight', 'top', 1000, PAIRS.sight],
  ['acog', 'ACOG Sight', 'top', 1000, PAIRS.sight],
  ['lps', 'Low Power Scope', 'top', 2000, ''],
  ['vzoom', 'Variable Zoom', 'top', 2000, 'extclip silencer'],
  ['ir', 'Infrared Scope', 'top', 2000, 'dualclip extclip grip silencer'],
  ['gl', 'Grenade Launcher', 'bottom', 3000, ''],
  ['mk', 'Masterkey', 'bottom', 1000, ''],
  ['silencer', 'Suppressor', 'muzzle', 2000, PAIRS.silencer],
  ['grip', 'Grip', 'bottom', 1000, 'acog dualclip elbit extclip ir reflex rf silencer'],
  ['extclip', 'Extended Mag', 'trigger', 1000, 'acog elbit grip ir reflex rf silencer upgradesight vzoom'],
  ['dualclip', 'Dual Mag', 'trigger', 1000, 'acog elbit grip ir reflex rf silencer'],
  ['rf', 'Rapid Fire', 'trigger', 3000, 'acog dualclip elbit extclip grip reflex silencer'],
  ['ft', 'Flamethrower', 'bottom', 1000, ''],
  ['auto', 'Full Auto', 'trigger', 2000, ''],
  ['speed', 'Speed Reloader', 'trigger', 1000, ''],
  ['upgradesight', 'Upgraded Iron Sights', 'top', 250, ''],
  ['snub', 'Snub Nose', 'muzzle', 500, ''],
  ['dw', 'Dual Wield', 'bottom', 1000, ''],
].map(([id, label, point, cost, pairs]) => [id, { id, label, point, cost, pairs: pairs.split(' ') }]));
const ATTACHMENT_FLAGS = [
  'acog', 'auto', 'bayonet', 'dualclip', 'dw', 'elbit', 'extclip', 'fmj', 'ft', 'gl', 'grip', 'hp', 'ir', 'lps', 'mk',
  'reflex', 'rf', 'saddle', 'silencer', 'snub', 'speed', 'upgradesight', 'vzoom',
];

const COLORS = {
  Clear: '#ffffff', White: '#ffffff', Red: '#ff0000', Green: '#00ff00', Blue: '#0000ff', Pink: '#ff00ff', 'Light Blue': '#00ffff', Yellow: '#ffff00',
  Orange: '#ff4b00', Black: '#000000', Slate: '#263b4f',
};
// Prices are the game's own. Its level needs for looks are left out on purpose: enough points buys them at any level.
const look = (first, cost, labels) => labels.map((label, i) => ({ id: i + 1, flag: first + i, label, cost }));
const tint = (item) => ({ ...item, color: COLORS[item.label] });
const LOOKS = {
  camo: [
    ...look(1, 250, [
      'Dusty', 'Ice', 'Red', 'Olive', 'Nevada', 'Sahara', 'ERDL', 'Tiger', 'Berlin', 'Warsaw', 'Siberia', 'Yukon', 'Woodland', 'Flora',
    ]),
    { id: 15, flag: 15, label: 'Gold', cost: 50000, prestige: 1 },
  ],
  lens: look(17, 500, ['Red', 'Blue', 'Green', 'Orange', 'Yellow']).map(tint),
  reticle: look(23, 500, [
    'Split Circle', 'Lines and Dots', 'Rings', 'Smiley', 'Arrows 1', 'Arrows 2', 'Arrows 3', 'Bones', 'Burst', 'Circles 1', 'Circles 2',
    'Circles 3', 'Circles 4', 'Circles and Lines 1', 'Circles and Lines 2', 'Circles and Lines 3', 'Circles and Triangles 1',
    'Circles and Triangles 2', 'Cross 1', 'Cross 2', 'Cross 3', 'Cross 4', 'Cross 5', 'Diamond 1', 'Diamond 2', 'Heart', 'Radiation',
    'Skull', 'Square 1', 'Square 2', 'Squares and Cross', 'Star', 'Three Dots', 'Treyarch', 'Triangle 1', 'Triangle 2', 'X 1', 'X 2',
    'Yin Yang',
  ]),
  reticle_color: look(66, 250, ['Green', 'Blue', 'Pink', 'Light Blue', 'Yellow', 'Orange']).map(tint),
  tag: look(62, 1000, ['On the gun']),
  emblem: look(63, 1000, ['On the gun']),
};
const PLAIN = { lens: 'Clear', reticle: 'Red Dot', reticle_color: 'Red' };
const SIGHTS = new Set(['reflex', 'elbit']);
const FACE = 106;
const FACE_COLOR = 88;
const FACES = [
  ...['Stalker', 'Crom', 'Highlander', 'Sidewinder', 'Mantis', 'Militia', 'Apache', 'Sandman', 'Zulu', 'Blitz', 'Commando', 'Tundra',
    'Banshee', 'Dutch', 'Ranger', 'Smoke'].map((label) => [label, 0]),
  ['Black Widow', 4], ['Death', 8], ['Reaper', 12], ['Jester', 16],
].map(([label, after], i) => ({ id: i + 1, label, cost: 500, after }));
const FACE_COLORS = ['Red', 'Green', 'Blue', 'Yellow', 'Pink', 'Light Blue', 'Black', 'Slate'].map((label, i) => tint({ id: i + 1, label, cost: 100 }));
const gear = (rows) => rows.map(([id, label, cost]) => ({ id, label, cost, level: CLASS_LEVEL }));
const GEAR = {
  lethal: gear([[63, 'Frag', 0], [64, 'Semtex', 2000], [65, 'Tomahawk', 2000]]),
  tactical: gear([[67, 'Willy Pete', 0], [68, 'Nova Gas', 1500], [69, 'Flashbang', 1500], [70, 'Concussion', 1500], [71, 'Decoy', 1500]]),
  equipment: gear([
    [0, 'None', 0], [77, 'Camera Spike', 2000], [74, 'C4', 2000], [76, 'Tactical Insertion', 2500], [75, 'Jammer', 2500],
    [78, 'Motion Sensor', 5000], [73, 'Claymore', 5000],
  ]),
  perk1: gear([[150, 'Lightweight', 0], [152, 'Scavenger', 2000], [154, 'Ghost', 2000], [156, 'Flak Jacket', 2000], [158, 'Hardline', 2000]]),
  perk2: gear([[164, 'Hardened', 0], [162, 'Scout', 2000], [160, 'Steady Aim', 2000], [166, 'Sleight of Hand', 2000], [WARLORD, 'Warlord', 2000]]),
  perk3: gear([[178, 'Tactical Mask', 0], [170, 'Marathon', 2000], [172, 'Ninja', 2000], [174, 'Second Chance', 2000], [176, 'Hacker', 2000]]),
};
export const PERKS = [...GEAR.perk1, ...GEAR.perk2, ...GEAR.perk3];
export const CHALLENGE_GUNS = [...GUNS, ...GEAR.lethal.map((item) => ({ ...item, group: 'Lethal' }))];
const STREAK_ITEMS = [
  [193, 'Spy Plane', 3, 0], [195, 'RC-XD', 3, 1200], [206, 'Counter-Spy Plane', 4, 1600], [198, 'SAM Turret', 4, 1600],
  [194, 'Care Package', 5, 0], [201, 'Napalm Strike', 5, 2400], [196, 'Sentry Gun', 6, 3200], [200, 'Mortar Team', 6, 3200],
  [203, 'Attack Helicopter', 7, 0], [211, 'Valkyrie Rockets', 7, 4000], [202, 'Blackbird', 8, 4500],
  [207, 'Rolling Thunder', 8, 4500], [205, 'Chopper Gunner', 9, 5000], [209, 'Attack Dogs', 11, 6000], [208, 'Gunship', 11, 6000],
].map(([id, label, kills, cost]) => ({ id, label, kills, cost }));

export const CLASS_NAMES = [
  ...[1, 2, 3, 4, 5].map((n) => ({ label: `Custom ${n}`, prestige: 0 })),
  ...[1, 2, 3, 4, 5].map((n) => ({ label: `Prestige ${n}`, prestige: 2 * n - 1 })),
];

export const points = (n) => `${n.toLocaleString('en-US')} points`;

export function get(bytes, bit, width) {
  let value = 0;
  for (let i = 0; i < width; i += 1) {
    const at = DATA + bit + i;
    if ((bytes[at >> 3] >> (at & 7)) & 1) value += 2 ** i;
  }
  return value;
}

function set(bytes, bit, width, value) {
  for (let i = 0; i < width; i += 1) {
    const at = DATA + bit + i;
    const on = Math.floor(value / 2 ** i) % 2;
    bytes[at >> 3] = (bytes[at >> 3] & ~(1 << (at & 7))) | (on << (at & 7));
  }
}

function text(bytes, bit, size) {
  let value = '';
  for (let i = 0; i < size; i += 1) {
    const code = get(bytes, bit + 8 * i, 8);
    if (!code) break;
    value += String.fromCharCode(code);
  }
  return value;
}

// Older copies of the page could store a save the game had not filled in yet. It holds nothing.
export const isBlank = (bytes) => bytes.length === SIZE && bytes.every((byte) => !byte);

export const asSave = (bytes) => (bytes.length === SIZE && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4) === VERSION ? bytes : null);

export function readProgress(files) {
  try {
    return asSave(Uint8Array.from(atob(files[PROGRESS_FILE]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function withProgress(files, bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return { ...files, [PROGRESS_FILE]: btoa(text) };
}

export function rankOf(bytes) {
  const xp = bytes ? get(bytes, XP, 32) : 0;
  let level = 1;
  let floor = 0;
  while (level < MAX_LEVEL && xp >= floor + XP_PER_LEVEL[level - 1]) {
    floor += XP_PER_LEVEL[level - 1];
    level += 1;
  }
  const top = level === MAX_LEVEL;
  return {
    level,
    prestige: bytes ? get(bytes, PRESTIGE, 32) : 0,
    points: bytes ? get(bytes, POINTS, 32) : 0,
    left: top ? 0 : floor + XP_PER_LEVEL[level - 1] - xp,
    fraction: top ? 1 : (xp - floor) / XP_PER_LEVEL[level - 1],
    next: nextUnlock(level),
  };
}

const TOTALS = { won: WINS, lost: LOSSES, drawn: TIES, finished: COMPLETED, xp: XP, prestige: PRESTIGE };

export const saveTotals = (bytes) => (!bytes ? 'unreadable' : Object.entries(TOTALS).map(([name, bit]) => `${name} ${get(bytes, bit, 32)}`).join(' '));

const gain = (kept, next, bit) => get(next, bit, 32) - get(kept, bit, 32);

export const finishedAnother = (before, after) => Boolean(before && after) && gain(before, after, COMPLETED) > 0;

// The part of a save's record that playing cannot have taken away since an earlier one, or ''.
export function recordProblem(kept, next) {
  if (!next) return 'unreadable';
  // The game counts a loss when a match starts, and takes it back after a win or a draw.
  return ['won', 'drawn', 'finished'].find((name) => gain(kept, next, TOTALS[name]) < 0) || (gain(kept, next, LOSSES) < -1 ? 'lost' : '');
}

// The same for the save that directly follows another, with its level and Prestige.
export function saveProblem(kept, next) {
  const record = recordProblem(kept, next);
  if (record) return record;
  if (!gain(kept, next, PRESTIGE)) return gain(kept, next, XP) < 0 ? 'xp' : '';
  return gain(kept, next, PRESTIGE) === 1 && get(next, PRESTIGE, 32) <= MAX_PRESTIGE && rankOf(kept).level === MAX_LEVEL && !get(next, XP, 32) ? '' : 'prestige';
}

// The same for a save that any number of matches can lie between, such as the account's and the browser's.
export function laterProblem(kept, next) {
  const record = recordProblem(kept, next);
  if (record) return record;
  const prestiges = gain(kept, next, PRESTIGE);
  if (prestiges < 0 || get(next, PRESTIGE, 32) > MAX_PRESTIGE) return 'prestige';
  return !prestiges && gain(kept, next, XP) < 0 ? 'xp' : '';
}

// The game keeps counting after the last level, and offers the next Prestige only when the count is full.
export const xpToPrestige = (bytes) => (bytes && rankOf(bytes).prestige < MAX_PRESTIGE ? Math.max(0, FULL_XP - get(bytes, XP, 32)) : null);
export const canPrestige = (bytes) => xpToPrestige(bytes) === 0;

export const hasPrestiged = (bytes, from) => rankOf(bytes).prestige === from + 1 && !get(bytes, XP, 32);

// Everyone for themselves. The save does not say who lost these.
export const FREE_FOR_ALL = new Set(['dm', 'gun', 'oic', 'shrp', 'hlnd']);

const REPORT_WEAPONS = [...GUNS, ...GEAR.lethal, ...STREAK_ITEMS];

const UNLOCKS = [
  ...GUNS,
  { label: 'Create a Class', level: CLASS_LEVEL },
  { label: 'killstreak choice', level: STREAK_LEVEL },
];

function nextUnlock(level) {
  const unlocks = UNLOCKS.filter((item) => item.level > level);
  const at = Math.min(...unlocks.map((item) => item.level));
  return unlocks.length ? { level: at, labels: unlocks.filter((item) => item.level === at).map((item) => item.label) } : null;
}

export function matchReport(before, after, gametype = '', dropped = false) {
  const gained = (bit) => Math.max(0, get(after, bit, 32) - get(before, bit, 32));
  const [from, to] = [rankOf(before), rankOf(after)];
  const completed = gained(COMPLETED) > 0;
  // The loss counts from the start of a match, so the save from before it can hold it already. Free-for-All has no result.
  const result = FREE_FOR_ALL.has(gametype) ? null
    : (gained(WINS) && 'won') || (gained(TIES) && 'tied') || ((completed || (gained(LOSSES) && !dropped)) && 'lost') || null;
  // A match left early counts a loss too, but the report is then still about the match before it.
  const finished = completed || gained(WINS) > 0 || gained(TIES) > 0;
  // The report only names a top weapon in wager matches, but the save counts kills for each one.
  const weapon = REPORT_WEAPONS.map(({ id, label }) => ({ label, kills: gained(itemBit(id) + ITEM_KILLS) })).reduce((a, b) => (b.kills > a.kills ? b : a));
  const nemesis = {
    name: text(after, REPORT.nemesisName, NAME_SIZE).replace(CLAN_TAG, ''), killedYou: get(after, REPORT.nemesisKilledYou, 16), kills: get(after, REPORT.nemesisKills, 16),
  };
  return {
    result,
    kills: gained(KILLS),
    deaths: gained(DEATHS),
    xp: gained(XP),
    points: gained(POINTS),
    finished,
    streak: finished ? get(after, REPORT.streak, 16) : 0,
    weapon: finished && weapon.kills ? weapon : null,
    // These come with the game's own report, which stays from an earlier match when this one did not finish.
    ...(finished && {
      score: gained(SCORE), headshots: get(after, REPORT.headshots, 16), bonus: get(after, REPORT.matchBonus, 16),
      nemesis: nemesis.name && nemesis.killedYou + nemesis.kills ? nemesis : null,
    }),
    medals: MEDALS.map(([at, label, art]) => ({ label, art, count: Math.max(...at.map((index) => gained(STATS + 32 * index))) }))
      .filter(({ count }) => count > 0),
    before: from,
    after: to,
    unlocks: UNLOCKS.filter((item) => item.level > from.level && item.level <= to.level).map((item) => item.label),
  };
}

// The arcade profile's format. Nothing for a match that ended before anyone scored.
export function matchResult(before, after, gametype, dropped = false) {
  const { result, finished, kills, deaths, streak, xp } = matchReport(before, after, gametype, dropped);
  if (!result && !finished && !kills && !deaths && !xp) return null;
  return { ...(result && { result: result === 'tied' ? 'draw' : result }), kills, deaths, extras: { streak, xp } };
}

export const itemBit = (id) => ITEMS + id * ITEM_BITS;
const weaponBit = (id) => WEAPONS + id * WEAPON_BITS;
const classBit = (index) => (index < 5 ? CLASSES + index * CLASS_BITS : PRESTIGE_CLASSES + (index - 5) * CLASS_BITS);
const field = (bytes, index, name) => get(bytes, classBit(index) + FIELDS[name], 8);
const setField = (bytes, index, name, value) => set(bytes, classBit(index) + FIELDS[name], 8, value);
export const owns = (bytes, item) => item.cost === 0 || get(bytes, itemBit(item.id) + OWNED, 1) === 1;

const owned = { state: 'owned', note: 'Owned' };
const locked = (note) => ({ state: 'locked', note });
const forSale = (bytes, cost) => (get(bytes, POINTS, 32) >= cost
  ? { state: 'buy', note: points(cost), cost }
  : locked(points(cost)));

function gunStatus(bytes, gun) {
  if (owns(bytes, gun)) return owned;
  if (gun.level === CLASSIFIED) {
    const left = GUNS.filter((other) => other.group === gun.group && other !== gun && !owns(bytes, other)).length;
    if (left) return locked(`Buy ${left} more ${gun.group.toLowerCase()} first`);
  } else if (rankOf(bytes).level < gun.level) {
    return locked(`Level ${gun.level}`);
  }
  return forSale(bytes, gun.cost);
}

function perkOptions(bytes, perks, current) {
  return perks.flatMap((perk) => {
    const base = { ...perk, ...(owns(bytes, perk) ? owned : forSale(bytes, perk.cost)) };
    const pro = { id: perk.id + 1, label: `${perk.label} Pro`, cost: PRO_COST };
    const done = [0, 1, 2].filter((n) => get(bytes, itemBit(perk.id) + n, 1)).length;
    if (owns(bytes, pro)) return [...(current === perk.id ? [base] : []), { ...pro, ...owned }];
    if (done < 3) return [base, { ...pro, ...locked(`${done} of 3 challenges`) }];
    return [base, { ...pro, ...(owns(bytes, perk) ? forSale(bytes, PRO_COST) : locked(`Buy ${perk.label} first`)) }];
  });
}

const gunIn = (bytes, index, side) => GUNS.find((gun) => gun.id === field(bytes, index, side));

function fitted(bytes, index, side) {
  const gun = gunIn(bytes, index, side);
  return POINTS_ON_GUN
    .map((point) => gun?.fits[field(bytes, index, `${side}_${point}`) - 1])
    .filter(Boolean);
}

const roomFor = (bytes, index, side) => (side === 'primary' && Math.floor(field(bytes, index, 'perk2') / 2) * 2 === WARLORD ? 2 : 1);

function attachmentOptions(bytes, index, side) {
  const gun = gunIn(bytes, index, side);
  const on = fitted(bytes, index, side);
  const two = roomFor(bytes, index, side) === 2;
  return (gun?.fits || []).map((id, i) => {
    const part = ATTACHMENTS[id];
    const selected = on.includes(id);
    const clash = two && !selected && on.find((other) => on.length === 2 || !ATTACHMENTS[other].pairs.includes(id));
    let status = owned;
    if (clash) status = locked(on.length === 2 ? 'Take one off first' : `Not with ${ATTACHMENTS[clash].label}`);
    else if (!get(bytes, weaponBit(gun.id) + WEAPON_ATTACHMENTS + i + 1, 1)) status = forSale(bytes, part.cost);
    return { id, label: part.label, selected, ...status };
  });
}

const lookBit = (bytes, index, flag) => weaponBit(field(bytes, index, 'primary')) + WEAPON_LOOKS + flag;

function lookOptions(bytes, index, kind) {
  const plain = { id: 0, label: PLAIN[kind] || 'None', ...owned };
  const { prestige } = rankOf(bytes);
  return [COLORS[plain.label] ? tint(plain) : plain, ...LOOKS[kind].map((item) => {
    if (get(bytes, lookBit(bytes, index, item.flag), 1)) return { ...item, ...owned };
    return { ...item, ...(prestige < (item.prestige || 0) ? locked(`Prestige ${item.prestige}`) : forSale(bytes, item.cost)) };
  })];
}

function faceOptions(bytes) {
  const has = (item) => get(bytes, itemBit(FACE + item.id) + OWNED, 1) === 1;
  const count = FACES.filter(has).length;
  return [{ id: 0, label: 'None', ...owned }, ...FACES.map((item) => {
    if (has(item)) return { ...item, ...owned };
    return { ...item, ...(count < item.after ? locked(`Buy ${item.after - count} more first`) : forSale(bytes, item.cost)) };
  })];
}

const faceColorOptions = (bytes) => [tint({ id: 0, label: 'White', ...owned }), ...FACE_COLORS.map((item) => ({
  ...item, ...(get(bytes, itemBit(FACE_COLOR + item.id) + OWNED, 1) ? owned : forSale(bytes, item.cost)),
}))];

const kindOf = (slot) => (slot.startsWith('primary_') && LOOKS[slot.slice(8)] ? slot.slice(8) : '');

export function optionsFor(bytes, index, slot) {
  if (slot === 'primary_attachments') return attachmentOptions(bytes, index, 'primary');
  if (slot === 'secondary_attachments') return attachmentOptions(bytes, index, 'secondary');
  const current = field(bytes, index, slot);
  let options;
  if (kindOf(slot)) options = lookOptions(bytes, index, kindOf(slot));
  else if (slot === 'face') options = faceOptions(bytes);
  else if (slot === 'face_color') options = faceColorOptions(bytes);
  else if (slot.startsWith('perk')) options = perkOptions(bytes, GEAR[slot], current);
  else if (GEAR[slot]) options = GEAR[slot].map((item) => ({ ...item, ...(owns(bytes, item) ? owned : forSale(bytes, item.cost)) }));
  else {
    options = GUNS
      .filter((gun) => SECONDARY_GROUPS.has(gun.group) === (slot === 'secondary'))
      .map((gun) => ({ ...gun, ...gunStatus(bytes, gun) }));
  }
  return options.map((option) => ({ ...option, selected: option.id === current }));
}

export function slotsOf(bytes, index) {
  const chosen = (slot) => optionsFor(bytes, index, slot).filter((option) => option.selected).map((option) => option.label).join(' + ') || 'None';
  const hasParts = (side) => gunIn(bytes, index, side)?.fits.length > 0;
  const sight = fitted(bytes, index, 'primary').some((id) => SIGHTS.has(id));
  return [
    ['primary', 'Primary'],
    hasParts('primary') && ['primary_attachments', 'Attachments'],
    ['primary_camo', 'Camo'],
    sight && ['primary_reticle', 'Reticle'],
    sight && ['primary_reticle_color', 'Reticle color'],
    sight && ['primary_lens', 'Lens'],
    ['primary_tag', 'Clan tag'],
    ['primary_emblem', 'Emblem'],
    ['secondary', 'Secondary'],
    hasParts('secondary') && ['secondary_attachments', 'Secondary attachment'],
    ['lethal', 'Lethal'],
    ['tactical', 'Tactical'],
    ['equipment', 'Equipment'],
    ['perk1', 'Perk 1'],
    ['perk2', 'Perk 2'],
    ['perk3', 'Perk 3'],
    ['face', 'Face paint'],
    field(bytes, index, 'face') > 0 && ['face_color', 'Face paint color'],
  ].filter(Boolean).map(([id, label]) => ({ id, label, value: chosen(id) }));
}

function pay(bytes, option) {
  if (option.state === 'locked') throw new Error(`${option.label} is locked: ${option.note}.`);
  if (option.state !== 'buy') return false;
  set(bytes, POINTS, 32, get(bytes, POINTS, 32) - option.cost);
  set(bytes, SPENT, 32, get(bytes, SPENT, 32) + option.cost);
  return true;
}

function fit(bytes, index, side, parts) {
  const { fits } = gunIn(bytes, index, side);
  for (const point of POINTS_ON_GUN) setField(bytes, index, `${side}_${point}`, 0);
  for (const id of parts) setField(bytes, index, `${side}_${ATTACHMENTS[id].point}`, fits.indexOf(id) + 1);
}

function equipAttachment(bytes, index, side, option) {
  const gun = gunIn(bytes, index, side);
  const on = fitted(bytes, index, side);
  if (option.selected) return fit(bytes, index, side, on.filter((id) => id !== option.id));
  if (pay(bytes, option)) {
    set(bytes, weaponBit(gun.id) + WEAPON_ATTACHMENTS + gun.fits.indexOf(option.id) + 1, 1, 1);
    set(bytes, ANY_WEAPON_ATTACHMENTS + ATTACHMENT_FLAGS.indexOf(option.id), 1, 1);
  }
  return fit(bytes, index, side, roomFor(bytes, index, side) === 2 ? [...on, option.id] : [option.id]);
}

export function equip(before, index, slot, id) {
  const bytes = before.slice();
  const option = optionsFor(bytes, index, slot).find((item) => item.id === id);
  if (!option) throw new Error('That does not fit this class any more. Pick again.');
  if (slot.endsWith('_attachments')) {
    equipAttachment(bytes, index, slot.split('_')[0], option);
    return bytes;
  }
  if (option.selected) return bytes;
  const bought = pay(bytes, option);
  setField(bytes, index, slot, id);
  if (kindOf(slot)) {
    if (bought) set(bytes, lookBit(bytes, index, option.flag), 1, 1);
    return bytes;
  }
  if (slot === 'face' || slot === 'face_color') {
    if (bought) set(bytes, itemBit((slot === 'face' ? FACE : FACE_COLOR) + id) + OWNED, 1, 1);
    return bytes;
  }
  if (bought) set(bytes, itemBit(id) + OWNED, 1, 1);
  if (slot === 'primary' || slot === 'secondary') {
    for (const part of [...POINTS_ON_GUN, ...GUN_LOOKS]) setField(bytes, index, `${slot}_${part}`, 0);
  }
  if (slot === 'perk1') setField(bytes, index, 'body', 98 + Math.floor((id - 150) / 2));
  if (slot === 'perk2') fit(bytes, index, 'primary', fitted(bytes, index, 'primary').slice(0, roomFor(bytes, index, 'primary')));
  return bytes;
}

const heldStreaks = (bytes) => STREAKS.map((bit) => get(bytes, bit, 8)).filter((id) => STREAK_ITEMS.some((item) => item.id === id));

export function streakOptions(bytes) {
  const held = heldStreaks(bytes);
  const allowed = rankOf(bytes).level >= STREAK_LEVEL;
  return STREAK_ITEMS.map((item) => {
    const selected = held.includes(item.id);
    const clash = held.map((id) => STREAK_ITEMS.find((other) => other.id === id)).find((other) => other.kills === item.kills);
    let status = owned;
    if (!allowed) status = locked(selected ? 'Equipped' : `Level ${STREAK_LEVEL}`);
    else if (!selected && held.length === STREAKS.length) status = locked('Take one off first');
    else if (!selected && clash) status = locked(`Same kills as ${clash.label}`);
    else if (!owns(bytes, item)) status = forSale(bytes, item.cost);
    return { ...item, selected, ...status };
  });
}

export function toggleStreak(before, id) {
  const bytes = before.slice();
  const option = streakOptions(bytes).find((item) => item.id === id);
  if (pay(bytes, option)) set(bytes, itemBit(id) + OWNED, 1, 1);
  const held = heldStreaks(bytes);
  const kept = option.selected ? held.filter((other) => other !== id) : [...held, id];
  const sorted = STREAK_ITEMS.filter((item) => kept.includes(item.id)).map((item) => item.id);
  STREAKS.forEach((bit, i) => set(bytes, bit, 8, sorted[i] ?? NO_STREAK));
  return bytes;
}
