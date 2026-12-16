function mechanicWorse(metric) {
  const lobby = metric.lobby[1];
  if (metric.better === 'zero') return Math.abs(metric.you) > Math.abs(lobby);
  if (metric.better === 'higher') return metric.you < lobby;
  return metric.you > lobby;
}

function mechanicValue(value, unit) {
  return unit === 'ms' ? `${Math.round(value)} ms` : `${Number(value).toFixed(1)}${unit}`;
}

export function biggestMechanicGap(mechanics) {
  const gaps = (mechanics?.metrics || []).filter(
    (metric) => metric.evidence !== 'early call' && metric.key !== 'peek_speed' && mechanicWorse(metric),
  );
  return gaps.sort((a, b) => (a.p ?? 1) - (b.p ?? 1))[0] || null;
}

export function headlinePills(mechanics) {
  if (!mechanics?.duels) return [];
  const [won, total] = mechanics.duels.you;
  const [lobbyWon, lobbyTotal] = mechanics.duels.lobby;
  const youPct = total ? won / total : 0;
  const lobbyPct = lobbyTotal ? lobbyWon / lobbyTotal : 0;
  const tested = mechanics.duels.evidence !== 'early call';
  const pills = [
    {
      key: 'duels',
      text: `${won}/${total} duels`,
      title: `Lobby won ${Math.round(lobbyPct * 100)}% of duels this game (${mechanics.duels.evidence})`,
      tone: tested ? (youPct < lobbyPct ? 'warn' : 'good') : '',
    },
  ];
  const killTime = (mechanics.metrics || []).find((metric) => metric.key === 'kill_time');
  if (killTime) {
    pills.push({
      key: 'kill_time',
      text: `${Math.round(killTime.you)} ms to kill`,
      title: `First shot to kill. Lobby median ${Math.round(killTime.lobby[1])} ms (${killTime.evidence})`,
      tone: killTime.evidence !== 'early call' ? (mechanicWorse(killTime) ? 'warn' : 'good') : '',
    });
  }
  return pills;
}

export function matchTakeaway(m) {
  const s = m?.study_summary_json || {};
  const flashes = Number(s.flashes_thrown || 0);
  const enemiesBlinded = Number(s.enemies_blinded || 0);
  const alliesBlinded = Number(s.allies_blinded || 0);
  const flashPeeks = Number(s.flash_peeks || 0);
  if (flashPeeks >= 1) {
    const times = flashPeeks === 1 ? 'once' : `${flashPeeks} times`;
    return { tone: 'warn', text: `You died up close ${times} within 2 s of your own flash, before firing. Stay in cover until your gun is back up and the flash pops, then swing.` };
  }
  const gap = biggestMechanicGap(s.mechanics);
  if (gap) {
    return {
      tone: 'warn',
      text: `${gap.label}: you ${mechanicValue(gap.you, gap.unit)}, lobby ${mechanicValue(gap.lobby[1], gap.unit)}. ${gap.fix}`,
    };
  }
  if (alliesBlinded >= 4) {
    return { tone: 'warn', text: `${alliesBlinded} teammate blinds. Check who was ready to peek at the pop.` };
  }
  if (flashes >= 10 && enemiesBlinded <= Math.floor(flashes * 0.35)) {
    return { tone: 'neutral', text: `Check how early the flash was visible and whether anyone could peek off it.` };
  }
  return { tone: 'neutral', text: `${s.fights_count || 0} duels and ${flashes} flashes to review.` };
}
