export function linkedMoment(moments, round, t) {
  const inRound = moments.map((m, i) => ({m, i})).filter(({m}) => m.round === round);
  const distance = ({m}) => Math.abs(m.t - t);
  const nearest = inRound.reduce((best, item) => !best || distance(item) < distance(best) ? item : best, null);
  // A precise event time wins over the lead-in to a different event.
  if (nearest && distance(nearest) <= .1) return nearest.i;
  // Older review links start five seconds before the event, site-entry links three.
  const leadIn = inRound.find(({m}) => {
    const lead = m.source === "Site entry" ? 3 : 5;
    return Math.abs(Math.max(0, m.link_time - lead) - t) < .51;
  });
  return leadIn?.i ?? (nearest && distance(nearest) <= 1 ? nearest.i : -1);
}
