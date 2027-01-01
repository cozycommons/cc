export function avatarIdentity(profile) {
  const seed = String(profile?.user_id || profile?.display_name || '?');
  let hash = [...seed].reduce((value, character) => ((value * 31) + character.charCodeAt(0)) >>> 0, 7);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  hash = (hash ^ (hash >>> 16)) >>> 0;
  return {
    hue: hash % 360,
    pips: (hash % 6) + 1,
    initial: profile?.display_name?.[0]?.toUpperCase() || '?',
  };
}

export const pipPositions = {
  1: [[12, 12]],
  2: [[8, 8], [16, 16]],
  3: [[7, 7], [12, 12], [17, 17]],
  4: [[8, 8], [16, 8], [8, 16], [16, 16]],
  5: [[7, 7], [17, 7], [12, 12], [7, 17], [17, 17]],
  6: [[8, 6], [8, 12], [8, 18], [16, 6], [16, 12], [16, 18]],
};
