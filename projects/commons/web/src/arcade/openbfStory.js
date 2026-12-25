// In the engine's order: the launch link takes a mission's place in this list, and a saved match names its map.
export const MISSIONS = [
  { id: 'bf2_geo1', place: 'Geonosis', label: 'Attack of the Clones' },
  { id: 'bf2_myg1', place: 'Mygeeto', label: 'Amongst the Ruins' },
  { id: 'bf2_spa2', place: 'Coruscant', label: 'A Desperate Rescue' },
  { id: 'bf2_fel1', place: 'Felucia', label: 'Heart of Darkness' },
  { id: 'bf2_spa3', place: 'Kashyyyk', label: 'First Line of Defense' },
  { id: 'bf2_kas2', place: 'Kashyyyk', label: 'A Line in the Sand' },
  { id: 'bf2_uta1', place: 'Utapau', label: 'Underground Ambush' },
  { id: 'bf2_cor1', place: 'Coruscant', label: 'Knightfall' },
  { id: 'bf2_nab2', place: 'Naboo', label: 'Imperial Diplomacy' },
  { id: 'bf2_spa4', place: 'Mustafar', label: 'Preventative Measures' },
  { id: 'bf2_mus1', place: 'Mustafar', label: 'Tying up Loose Ends' },
  { id: 'bf2_kam1', place: 'Kamino', label: 'Changing of the Guard' },
  { id: 'bf2_dea1', place: 'Death Star', label: 'Prison Break' },
  { id: 'bf2_pol1', place: 'Polis Massa', label: 'Birth of the Rebellion' },
  { id: 'bf2_tan1', place: 'Tantive IV', label: 'Recovering the Plans' },
  { id: 'bf2_spa1', place: 'Yavin 4', label: 'Vader’s Fist Strikes Back' },
  { id: 'bf2_yav1', place: 'Yavin 4', label: 'Revenge of the Empire' },
  { id: 'bf2_hot1', place: 'Hoth', label: 'Our Finest Hour' },
];
export const [TRAINING, FIRST_MISSION] = MISSIONS;

export function storyProgress({ recent = [], best_by_map: best = [] }) {
  const played = [...recent, ...best].filter((m) => m.mode === 'campaign');
  const maps = (matches) => new Set(MISSIONS.map((m) => m.id).filter((id) => matches.some((m) => m.map === id)));
  return { played: maps(played), done: maps(played.filter((m) => m.result === 'won')) };
}

// Goes on after the furthest finished mission. A player who skipped the training is not sent back to it, won or not.
export function nextMission({ played, done }) {
  const furthest = MISSIONS.map((m) => done.has(m.id)).lastIndexOf(true);
  if (furthest < 0) return [...played].some((id) => id !== TRAINING.id) ? FIRST_MISSION : TRAINING;
  return MISSIONS[furthest + 1] || MISSIONS.find((m) => m !== TRAINING && !done.has(m.id)) || null;
}
