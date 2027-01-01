// In the engine's order: the launch link takes a mission's place in `MISSIONS`, and a saved match names its map.
const RISE = [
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
// The first game's story, in two wars.
const CLONES = [
  { id: 'bf1_nab1', place: 'Naboo', label: 'Plains' },
  { id: 'bf1_nab2', place: 'Naboo', label: 'Theed' },
  { id: 'bf1_kas1', place: 'Kashyyyk', label: 'Islands' },
  { id: 'bf1_geo1', place: 'Geonosis', label: 'Spire' },
  { id: 'bf1_kam1', place: 'Kamino', label: 'Tipoca City' },
  { id: 'bf1_rhn1', place: 'Rhen Var', label: 'Harbor' },
  { id: 'bf1_kas2', place: 'Kashyyyk', label: 'Docks' },
];
const EMPIRE = [
  { id: 'tat1', place: 'Tatooine', label: 'Dune Sea' },
  { id: 'bf1_tat2', place: 'Tatooine', label: 'Mos Eisley' },
  { id: 'bf1_rhn2', place: 'Rhen Var', label: 'Citadel' },
  { id: 'bf1_yav2', place: 'Yavin 4', label: 'Arena' },
  { id: 'bf1_yav1', place: 'Yavin 4', label: 'Temple' },
  { id: 'bf1_hot1', place: 'Hoth', label: 'Echo Base' },
  { id: 'bf1_bes2', place: 'Bespin', label: 'Cloud City' },
  { id: 'bf1_bes1', place: 'Bespin', label: 'Platforms' },
  { id: 'bf1_end1', place: 'Endor', label: 'Bunker' },
];
export const STORIES = [
  { id: 'rise', label: 'Rise of the Empire', about: 'The Battlefront II story', unit: 'mission', missions: RISE },
  { id: 'clones', label: 'Clone Wars', about: 'The first Battlefront’s Clone Wars', unit: 'battle', missions: CLONES },
  { id: 'empire', label: 'Galactic Civil War', about: 'The first Battlefront’s Galactic Civil War', unit: 'battle', missions: EMPIRE },
];
export const MISSIONS = [...RISE, ...CLONES, ...EMPIRE];
export const [TRAINING] = RISE;

export const storyOf = (id) => STORIES.find((story) => story.missions.some((m) => m.id === id));

// Rise of the Empire counts from its training, the wars from their first battle.
export function missionNumber(id) {
  const { missions } = storyOf(id);
  return missions.findIndex((m) => m.id === id) + (missions === RISE ? 0 : 1);
}

export function storyProgress({ recent = [], best_by_map: best = [] }) {
  const played = [...recent, ...best].filter((m) => m.mode === 'campaign');
  const maps = (matches) => new Set(MISSIONS.map((m) => m.id).filter((id) => matches.some((m) => m.map === id)));
  return { played: maps(played), done: maps(played.filter((m) => m.result === 'won')) };
}

// Goes on after the furthest finished mission. A player who skipped the training is not sent back to it, won or not.
export function nextMission({ played, done }, { missions } = STORIES[0]) {
  const furthest = missions.map((m) => done.has(m.id)).lastIndexOf(true);
  if (furthest < 0) return missions === RISE && missions.some((m) => m !== TRAINING && played.has(m.id)) ? RISE[1] : missions[0];
  return missions[furthest + 1] || missions.find((m) => m !== TRAINING && !done.has(m.id)) || null;
}
