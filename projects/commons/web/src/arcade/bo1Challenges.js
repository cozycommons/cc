import { CHALLENGE_GUNS, PERKS, get, itemBit, owns, rankOf } from '../../../backend/arcade/bo1_web/progress.mjs';

// Targets, rewards and start levels come from the game's own challenge tables, positions from its save layout.
const TIERS = 8544;
const VALUES = 10104;
const CAREER_TIERS = 242312;
const CAREER_VALUES = 287464;
const ITEM_STATS = 5;
const ITEM_STAT_BITS = 74;
const HEADSHOTS = 3;
const KILLS = 5;
export const FIRST_LEVEL = 4;

const KILL_TARGETS = [10, 25, 75, 150, 300, 500, 750, 1000, 1500];
const KILL_XP = [250, 500, 1000, 2500, 5000, 7500, 10000, 20000, 20000];
const HEADSHOT_TARGETS = [5, 15, 30, 75, 150, 250, 350, 500];
const HEADSHOT_XP = [250, 500, 1000, 2500, 5000, 7500, 10000, 20000];
const NO_HEADSHOTS = new Set(['Launchers', 'Special', 'Lethal']);
const PRO_XP = 2000;
const SPRINT_UNITS_PER_MILE = 633;

// Per perk, in the order of the three flags in the save.
const PRO = {
  150: [[249, 15, 'Knife kills'], [248, 5, 'Get hurt by an enemy, get away and heal'], [250, 10, 'Offense medals']],
  152: [[262, 150, 'Resupply from dropped packs'], [261, 5, 'Kills with a resupplied Frag or Semtex'], [260, 5, '5 kills in one life']],
  154: [[240, 1, 'Destroy an enemy Sentry Gun'], [239, 30, 'Shoot down enemy aircraft with a launcher'], [241, 20, 'Kills while the enemy has a Spy Plane or Blackbird up']],
  156: [[236, 10, 'Demolition and Sabotage bomb medals'], [238, 5, 'Throw back enemy grenades'], [237, 10, 'Survive explosions']],
  158: [[247, 10, 'Share Care Packages'], [246, 1, 'Earn 7 killstreaks in one match'], [245, 1, 'Get 7 kills in one life']],
  160: [[272, 150, 'Kills without aiming down the sight'], [273, 1, 'Two knife kills within 5 seconds'], [274, 100, 'Kills right after sprinting']],
  162: [[264, 50, 'One Shot Kill medals'], [263, 30, 'Headshots'], [265, 50, 'Kills with a secondary weapon']],
  164: [[233, 10, 'Kills through walls'], [235, 200, 'Bullet hits on enemy aircraft'], [234, 1, 'Shoot enemy equipment through a wall']],
  166: [[270, 10, 'Reload in the middle of a fight, then get the kill'], [271, 30, 'Kills within 5 seconds of a reload'], [269, 150, 'Kills while aiming down the sight']],
  168: [[258, 1, 'Kill several enemies with one Frag or Semtex'], [259, 150, 'Kills with two attachments on the gun'], [257, 10, 'Kills with a Frag or Semtex']],
  170: [[253, 16458, 'Sprint 26 miles', SPRINT_UNITS_PER_MILE], [252, 10, 'First Blood medals'], [251, 15, 'Flag captures']],
  172: [[256, 150, 'Kills with a Suppressor'], [255, 10, 'Plant bombs'], [254, 5, 'Backstabber medals']],
  174: [[267, 10, 'Kills in Second Chance'], [266, 1, 'Headshot in Second Chance'], [268, 5, 'In Second Chance, kill the enemy who shot you']],
  176: [[242, 10, 'Destroy enemy equipment or explosives'], [243, 25, 'Kills with Claymores or C4'], [244, 25, 'Kills near your own Jammer or Motion Sensor']],
  178: [[276, 20, 'Kill flashed enemies'], [275, 20, 'Kill enemies slowed by a Concussion'], [277, 20, 'Kill enemies in Nova Gas']],
};

const MEDAL_TARGETS = [20, 50, 100, 200];
const MEDAL_XP = [700, 1500, 3000, 5000];
const SMALL = [5, 15, 30, 75];
const SMALL_XP = [250, 500, 1750, 3000];
const DOMINATE = [2, 5, 15, 30];
const DOMINATE_XP = [2000, 5000, 10000, 10000];
const CRUSH = [2, 5, 10, 20];
const CRUSH_XP = [4000, 8000, 15000, 15000];
const RADAR = [10, 25, 75, 150];
const RADAR_XP = [1000, 2500, 5000, 10000];
const list = (level, rows) => rows.map(([index, label, targets, xp]) => ({ index, label, targets, xp, level }));
const once = (level, xp, rows) => list(level, rows.map(([index, label]) => [index, label, [1], [xp]]));

const GENERAL = [
  { label: 'Basics', items: list(FIRST_LEVEL, [
    [225, 'Medals', [50, 100, 175, 350, 700, 1200, 1750, 2000], [500, 1000, 2000, 4000, 7000, 10000, 10000, 20000]],
    [6, 'Finish matches', [10, 50, 100, 300, 500], [500, 2500, 5000, 10000, 10000]],
    [16, 'Top 3 on your team', [5, 15, 50, 75, 150], [500, 2500, 5000, 10000, 10000]],
    [12, 'Multikills', [5, 25, 50, 100], [2000, 5000, 10000, 10000]],
    [7, 'Bullet kills while crouched', SMALL, SMALL_XP],
    [14, 'Bullet kills while prone', SMALL, SMALL_XP],
    [15, 'Kills with an enemy’s gun', [5, 15, 30], [500, 2500, 5000]],
    [13, 'Bullet kills through walls', [5, 10, 30], [500, 1000, 2500]],
    [9, 'Kills within 5 seconds of diving', [5, 15], [500, 1000]],
    [17, 'Destroy cars', [5, 15], [250, 500]],
    [8, 'Dive through glass', [10], [250]],
    [11, 'Fall more than 15 feet and live', [1], [250]],
    [10, 'Fall to your death', [1], [250]],
  ]) },
  { label: 'Match types', items: list(8, [
    [95, 'Win a Team Deathmatch by 2,000 points', DOMINATE, DOMINATE_XP],
    [94, 'Win a Team Deathmatch by 3,000 points', CRUSH, CRUSH_XP],
    [63, 'Win a Free-for-All by 7 kills', DOMINATE, DOMINATE_XP],
    [62, 'Win a Free-for-All by 12 kills', CRUSH, CRUSH_XP],
  ]) },
  { label: 'Killstreaks', items: list(10, [
    [143, 'Kills while your Spy Plane is up', RADAR, RADAR_XP],
    [141, 'Kills while your Counter-Spy Plane is up', RADAR, RADAR_XP],
    [142, 'Kills while your Blackbird is up', [5, 15, 30, 50], RADAR_XP],
  ]) },
  { label: 'Medals', items: list(15, [
    ...[[165, 'Assist'], [183, 'First Blood'], [195, 'One Shot Kill'], [192, 'Long Shot'], [196, 'Payback'], [166, 'Avenger'],
      [198, 'Rescuer'], [171, 'Buzz Kill'], [167, 'Backstabber'], [182, 'Execution'], [223, 'Stuck'], [161, 'Afterlife'],
      [164, 'Assisted Suicide'], [201, 'Share Package'], [191, 'Hijacker'], [199, 'Revive']].map((row) => [...row, MEDAL_TARGETS, MEDAL_XP]),
    [168, 'Bankshot', [1], [5000]],
  ]) },
  { label: 'Skill', items: [
    ...list(20, [
      [114, 'Kill the enemy with the highest score', [10, 30], [2500, 5000]],
      [111, 'Kill everyone on the other team', [10, 30, 50], [2500, 5000, 10000]],
      [122, 'Kills with a grenade you threw back', SMALL, [2500, 5000, 10000, 10000]],
      [109, 'Kills with a cooked grenade', [5, 10, 20], [500, 1000, 5000]],
      [108, 'Kills with an exploding car', [5, 10, 20], [1000, 2500, 5000]],
      [123, 'Kill enemies right after their Tactical Insertion', [5, 15], [2500, 5000]],
    ]),
    ...once(20, 2500, [
      [112, 'Two Tomahawk kills in one life'], [106, 'Two Ballistic Knife kills in one life'],
      [115, 'Full magazine without a miss: assault rifle'], [119, 'Full magazine without a miss: submachine gun'],
      [118, 'Full magazine without a miss: pistol'], [117, 'Full magazine without a miss: light machine gun'],
      [120, 'Full magazine without a miss: sniper rifle'],
    ]),
    ...once(20, 1000, [[110, 'Kill within 5 seconds of diving through glass']]),
    ...once(20, 250, [[116, 'Both Olympia shells without a miss']]),
  ] },
  { label: 'Final killcam', items: [
    ...list(30, [[30, 'Get the last kill of a match', [5, 10, 20], [2500, 5000, 10000]]]),
    ...once(30, 2500, [
      [32, 'Backstab'], [40, 'Tomahawk'], [46, 'Semtex stuck to the enemy'], [48, 'Explosive bolt'], [33, 'Ballistic Knife'], [34, 'C4'], [38, 'Nova Gas'],
      [45, 'RC-XD'], [49, 'Care Package'], [47, 'Sentry Gun'], [43, 'Mortar Team'], [44, 'Napalm Strike'], [31, 'Rolling Thunder'],
      [36, 'Attack Helicopter'], [35, 'Chopper Gunner'], [39, 'Gunship'], [37, 'Attack Dogs'], [42, 'Death Machine'], [41, 'Grim Reaper'],
    ].map(([index, label]) => [index, `With: ${label}`])),
  ] },
];

const CAREER_XP = [2500, 5000, 7500, 10000, 10000, 10000, 10000, 20000];
const MANY = [50, 100, 200, 500, 1000, 1500, 5000, 7500];
const CAREER = [
  [105, 'Kills', [100, 400, 750, 1500, 5000, 7500, 15000, 25000]],
  [98, 'Headshots', MANY],
  [3, 'Assists', MANY],
  [124, 'Killstreaks earned', MANY],
  [310, 'Wins', [20, 50, 100, 150, 500, 1000, 1500, 2000], [2500, 5000, 7500, 10000, 10000, 10000, 10000, 10000]],
  [301, 'Top 3 finishes', [10, 25, 50, 100, 150, 250, 500, 750]],
  [303, 'First places', [5, 10, 20, 40, 75, 100, 150, 300]],
  [6, 'Matches finished', [50, 100, 200, 300, 500, 750, 1200, 2000]],
  [285, 'Score', [50000, 100000, 200000, 500000, 1000000, 1500000, 2500000, 5000000]],
  [299, 'Hours played', [5, 15, 30, 75, 150, 250, 350, 500].map((hours) => hours * 3600), CAREER_XP, 3600],
];

function progress({ label, targets, xp, unit = 1, tier, value }) {
  const done = tier >= targets.length;
  const target = targets[Math.min(tier, targets.length - 1)];
  const shown = done ? target : Math.min(value, target);
  const count = (n) => Math.floor(n / unit);
  return {
    label, done, value: count(shown), target: count(target), fraction: shown / target,
    tier: Math.min(tier, targets.length), tiers: targets.length, xp: done ? 0 : xp[tier],
  };
}

export function proChallenges(bytes) {
  return PERKS.map((perk) => {
    const items = PRO[perk.id].map(([index, target, label, unit], flag) => progress({
      label, targets: [target], xp: [PRO_XP], unit, tier: get(bytes, itemBit(perk.id) + flag, 1), value: get(bytes, VALUES + 16 * index, 16),
    }));
    return { id: perk.id, label: perk.label, owned: owns(bytes, perk), pro: owns(bytes, { id: perk.id + 1 }), items, done: items.filter((item) => item.done).length };
  });
}

export function gunChallenges(bytes) {
  const row = (gun, stat, label, targets, xp) => {
    const at = itemBit(gun.id) + ITEM_STATS + ITEM_STAT_BITS * stat;
    return progress({ label, targets, xp, tier: get(bytes, at, 5), value: get(bytes, at + 5, 16) });
  };
  return CHALLENGE_GUNS.filter((gun) => owns(bytes, gun)).map((gun) => ({
    id: gun.id,
    label: gun.label,
    group: gun.group,
    items: [
      row(gun, KILLS, 'Kills', gun.group === 'Pistols' ? [5, ...KILL_TARGETS.slice(1)] : KILL_TARGETS, KILL_XP),
      ...(NO_HEADSHOTS.has(gun.group) ? [] : [row(gun, HEADSHOTS, 'Headshots', HEADSHOT_TARGETS, HEADSHOT_XP)]),
    ],
  }));
}

export function generalChallenges(bytes) {
  const { level } = rankOf(bytes);
  return GENERAL.map((group) => ({
    label: group.label,
    items: group.items.map((item) => ({
      ...progress({ ...item, tier: get(bytes, TIERS + 5 * item.index, 5), value: get(bytes, VALUES + 16 * item.index, 16) }),
      from: level < item.level ? item.level : 0,
    })),
  }));
}

export function careerChallenges(bytes) {
  return CAREER.map(([index, label, targets, xp = CAREER_XP, unit]) => progress({
    label, targets, xp, unit, tier: get(bytes, CAREER_TIERS + 5 * index, 5), value: get(bytes, CAREER_VALUES + 32 * index, 32),
  }));
}
