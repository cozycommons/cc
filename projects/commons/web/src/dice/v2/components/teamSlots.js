const ALL_SLOTS = [
  { index: 0, team: 'blue' },
  { index: 1, team: 'blue' },
  { index: 2, team: 'clay' },
  { index: 3, team: 'clay' },
];

export function slotsFor(format) {
  return format === '1v1' ? ALL_SLOTS.filter(({ index }) => index % 2 === 0) : ALL_SLOTS;
}

export function pickedPlayers(slots, players) {
  return slots.map(({ index }) => players[index]).filter(Boolean);
}

export function teamsAreComplete(slots, players) {
  const ids = pickedPlayers(slots, players).map((player) => player.user_id);
  return ids.length === slots.length && new Set(ids).size === ids.length;
}
