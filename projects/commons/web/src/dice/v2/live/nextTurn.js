const SCORING_OUTCOMES = ['point', 'sink'];

export function nextTurn(teamOrder, teams, throws) {
  if (throws.length === 0) return { throwerId: teams[teamOrder[0]][0], diceBack: false };

  const teamOf = (playerId) => teamOrder.find((team) => teams[team].includes(playerId));
  const lastThrowerByTeam = {};
  let throwingTeam = null;
  let outcomes = [];
  for (const { thrower_id: throwerId, outcome } of throws) {
    const team = teamOf(throwerId);
    if (team === throwingTeam && teams[team].length === 2) {
      if (outcomes.length === 1 && lastThrowerByTeam[team] === throwerId) continue;
      if (outcomes.length === 2 && !outcomes.every((call) => SCORING_OUTCOMES.includes(call))) continue;
    }
    if (team !== throwingTeam || outcomes.length === teams[team].length) outcomes = [];
    throwingTeam = team;
    outcomes.push(outcome);
    lastThrowerByTeam[team] = throwerId;
  }

  const turnIsOver = outcomes.length === teams[throwingTeam].length;
  const diceBack = turnIsOver && outcomes.length > 1 && outcomes.every((outcome) => SCORING_OUTCOMES.includes(outcome));
  const nextTeam = turnIsOver && !diceBack ? teamOrder.find((team) => team !== throwingTeam) : throwingTeam;
  const members = teams[nextTeam];
  const nextIndex = (members.indexOf(lastThrowerByTeam[nextTeam]) + 1) % members.length;
  return { throwerId: members[nextIndex], diceBack };
}
