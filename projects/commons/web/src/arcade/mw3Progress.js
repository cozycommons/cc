const PROFILE_FILE = 'save/profile.json';
const MAX_XP = 10_000_000;
const WEAPON_NAME = /^[A-Za-z0-9_]{1,32}$/;

export const MAX_LEVEL = 20;
export const WEAPONS = [
  { id: 'iw5_m4_mp', label: 'M4', level: 1 },
  { id: 'iw5_ak47_mp', label: 'AK47', level: 2 },
  { id: 'iw5_acr_mp', label: 'ACR', level: 4 },
  { id: 'iw5_scar_mp', label: 'SCAR', level: 6 },
  { id: 'iw5_mp5_mp', label: 'MP5', level: 8 },
];
export const STREAKS = [
  { id: 'uav', label: 'UAV', level: 1, kills: 3 },
  { id: 'strike', label: 'Missile strike', level: 3, kills: 5 },
  { id: 'sentry', label: 'Sentry gun', level: 5, kills: 7 },
];

export const xpForLevel = (level) => 250 * (level - 1) * level;

export function levelFor(xp) {
  let level = 1;
  while (level < MAX_LEVEL && xp >= xpForLevel(level + 1)) level += 1;
  return level;
}

export function readProfile(files) {
  try {
    const saved = JSON.parse(atob(files[PROFILE_FILE]));
    if (saved.version !== 1 || !Number.isInteger(saved.xp) || saved.xp < 0 || saved.xp > MAX_XP) return null;
    return { xp: saved.xp, primary: WEAPON_NAME.test(saved.primary ?? '') ? saved.primary : null };
  } catch {
    return null;
  }
}

export function withWeapon(files, primary) {
  const xp = readProfile(files)?.xp ?? 0;
  return { ...files, [PROFILE_FILE]: btoa(JSON.stringify({ version: 1, xp, primary })) };
}

export function progressFor(profile) {
  const xp = profile?.xp ?? 0;
  const level = levelFor(xp);
  const floor = xpForLevel(level);
  const top = level === MAX_LEVEL;
  const locked = [...WEAPONS, ...STREAKS].filter((item) => item.level > level).sort((a, b) => a.level - b.level);
  const held = WEAPONS.find((weapon) => weapon.id === profile?.primary && weapon.level <= level) || WEAPONS[0];
  return {
    level,
    held,
    fraction: top ? 1 : (xp - floor) / (xpForLevel(level + 1) - floor),
    left: top ? 0 : xpForLevel(level + 1) - xp,
    next: locked.filter((item) => item.level === locked[0].level),
  };
}
