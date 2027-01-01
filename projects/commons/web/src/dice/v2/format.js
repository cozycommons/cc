const ANONYMOUS_PREFIX = 'Anonymous ';

function firstName(fullName) {
  const name = String(fullName || 'Player').trim();
  return name.startsWith(ANONYMOUS_PREFIX) ? name.slice(ANONYMOUS_PREFIX.length) : name.split(/\s+/)[0];
}

export function shortNames(fullNames) {
  const counts = {};
  for (const name of Object.values(fullNames)) {
    const first = firstName(name);
    counts[first] = (counts[first] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(fullNames).map(([id, name]) => {
    const first = firstName(name);
    const words = String(name || '').trim().split(/\s+/);
    const initial = words.length > 1 ? ` ${words.at(-1)[0]}` : '';
    return [id, counts[first] > 1 ? `${first}${initial}` : first];
  }));
}

export function joinNames(names) {
  return names.join(' & ');
}

function describeThrow({ thrower_id: throwerId, outcome, catcher_id: catcherId, characteristics, fifa }, who) {
  const thrower = who(throwerId);
  switch (outcome) {
    case 'point': return `${thrower} scored`;
    case 'sink': return `${thrower} sank it`;
    case 'self_sink': return `${thrower} self-sank`;
    case 'miss': return `${thrower} missed`;
    case 'caught': return catcherId
      ? `${thrower} hit the table, ${who(catcherId)} caught it`
      : `${thrower} hit the table, dead ball`;
    case 'invalid': return `${thrower} threw ${(characteristics?.length ? characteristics : ['short']).join(' and ')}`;
    case 'fifa':
      if (fifa?.finish === 'no_catch') return `${thrower} missed, ${who(fifa.kicker_id)} kicked, no catch`;
      if (fifa?.finish === 'goal') return `${who(fifa.kicker_id)} kicked a FIFA goal off ${thrower}`;
      if (fifa?.finish === 'kick_catch') return `${who(fifa.kicker_id)} kicked, ${who(fifa.catcher_id)} caught off ${thrower}`;
      if (fifa?.finish === 'goal_saved') return `${who(fifa.saver_id)} saved ${who(fifa.kicker_id)}’s kick`;
      return `FIFA off ${thrower}`;
    default: return `${thrower}: ${outcome}`;
  }
}

export function isThrow(play) {
  return play?.kind === 'observation' || play?.kind === 'throw';
}

export function leadPlayerId(play) {
  if (play.outcome === 'fifa' && play.fifa) {
    return play.fifa.finish === 'goal_saved' ? play.fifa.saver_id : play.fifa.kicker_id;
  }
  return play.thrower_id || play.responsible_player_id;
}

export function describePlay(play, names = {}) {
  const who = (id) => names[id] || 'Player';
  if (isThrow(play)) return describeThrow(play, who);
  switch (play.kind) {
    case 'retoss_decision': return `Retoss for ${who(play.thrower_id)}`;
    case 'score_checkpoint': return play.extended_target ? `Play to ${play.extended_target}` : `Score set to ${play.score?.[0]}–${play.score?.[1]}`;
    case 'off_roof': return `${who(play.responsible_player_id || play.thrower_id)} threw it off the roof`;
    case 'completion':
    case 'finish': return 'Game finished';
    case 'reopen': return 'Game reopened';
    default: return String(play.kind || '').replaceAll('_', ' ');
  }
}

export function plural(count, singular, many = `${singular}s`) {
  return `${count} ${count === 1 ? singular : many}`;
}

export function dayLabel(iso, now = new Date()) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return 'Undated';
  const startOfDay = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate());
  const daysAgo = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (daysAgo === 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

export function rankLabel(entry, fallback = '–') {
  return entry.rank == null ? fallback : `${entry.is_tied ? 'T' : ''}${entry.rank}`;
}

export function newRequestKey() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
