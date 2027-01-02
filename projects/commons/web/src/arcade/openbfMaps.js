import bespinPlatforms from './assets/bf-map-bespin-platforms.webp';
import cloudCity from './assets/bf-map-cloud-city.webp';
import coruscantTemple from './assets/bf-map-coruscant-temple.webp';
import dagobahSwamp from './assets/bf-map-dagobah-swamp.webp';
import deathStar from './assets/bf-map-death-star.webp';
import duneSea from './assets/bf-map-dune-sea.webp';
import endorBunker from './assets/bf-map-endor-bunker.webp';
import feluciaMarsh from './assets/bf-map-felucia-marsh.webp';
import geonosisPlains from './assets/bf-map-geonosis-plains.webp';
import geonosisSpire from './assets/bf-map-geonosis-spire.webp';
import hothEchoBase from './assets/bf-map-hoth-echo-base.webp';
import jabbasPalace from './assets/bf-map-jabbas-palace.webp';
import kaminoTipoca from './assets/bf-map-kamino-tipoca.webp';
import kashyyykDocks from './assets/bf-map-kashyyyk-docks.webp';
import kashyyykIslands from './assets/bf-map-kashyyyk-islands.webp';
import mosEisley from './assets/bf-map-mos-eisley.webp';
import mustafarRefinery from './assets/bf-map-mustafar-refinery.webp';
import mygeetoCity from './assets/bf-map-mygeeto-city.webp';
import nabooPlains from './assets/bf-map-naboo-plains.webp';
import nabooTheed from './assets/bf-map-naboo-theed.webp';
import polisMassa from './assets/bf-map-polis-massa.webp';
import rhenVarCitadel from './assets/bf-map-rhen-var-citadel.webp';
import rhenVarHarbor from './assets/bf-map-rhen-var-harbor.webp';
import spaceCw from './assets/bf-map-space-cw.webp';
import spaceGcw from './assets/bf-map-space-gcw.webp';
import tantiveIv from './assets/bf-map-tantive-iv.webp';
import utapauSinkhole from './assets/bf-map-utapau-sinkhole.webp';
import yavinArena from './assets/bf-map-yavin-arena.webp';
import yavinTemple from './assets/bf-map-yavin-temple.webp';

export const TERRAINS = ['Urban', 'Desert', 'Snow', 'Jungle', 'Ocean', 'Volcanic', 'Interior', 'Space'];
export const SCALES = ['Close Quarters', 'Medium', 'Large', 'Orbital'];

const map = (game, art, planet, arena, terrain, scale, tagline, highlights, favorite = false) => (
  { game, art, planet, arena, terrain, scale, tagline, highlights, favorite }
);
const ship = (art, planet, arena, tagline) => (
  map('bf2', art, planet, arena, 'Space', 'Orbital', tagline, ['Starfighters', 'Capital Ships', 'Boarding'], arena === 'Space Yavin')
);

// Every map id of `backend/arcade/openbf_rooms.py`, and the two space maps only the story has.
export const MAP_INFO = {
  tat1: map('bf1', duneSea, 'Tatooine', 'Dune Sea', 'Desert', 'Large', 'Wide dunes and rocky outposts under twin suns, with a stranded sandcrawler on the horizon.', ['Vehicles', 'Open Desert', 'Tusken Raiders']),
  bf1_tat2: map('bf1', mosEisley, 'Tatooine', 'Mos Eisley', 'Urban', 'Medium', 'Sun-baked alleys, flat rooftops and a busy docking bay in the galaxy’s roughest spaceport.', ['Infantry', 'Alleys', 'Rooftops'], true),
  bf1_bes1: map('bf1', bespinPlatforms, 'Bespin', 'Platforms', 'Urban', 'Large', 'Round landing pads joined by long, exposed bridges, with starfighters crossing the clouds between them.', ['Starfighters', 'Long Bridges', 'Snipers']),
  bf1_bes2: map('bf1', cloudCity, 'Bespin', 'Cloud City', 'Urban', 'Close Quarters', 'Gleaming sky plazas and narrow carbon-freezing walkways suspended above Bespin’s clouds.', ['Infantry', 'Chokepoints', 'Turrets'], true),
  bf1_end1: map('bf1', endorBunker, 'Endor', 'Bunker', 'Jungle', 'Medium', 'Giant trees, thick ferns and a shield bunker that every squad on the forest moon wants.', ['Speeder Bikes', 'Dense Forest', 'Ewoks'], true),
  bf1_geo1: map('bf1', geonosisSpire, 'Geonosis', 'Spire', 'Desert', 'Large', 'Red canyons around a towering hive spire, with long sightlines and little cover.', ['Walkers', 'Gunships', 'Canyons']),
  bf1_hot1: map('bf1', hothEchoBase, 'Hoth', 'Echo Base', 'Snow', 'Large', 'Walkers march over open snow toward the trenches and the hangar of Echo Base.', ['Walkers', 'Snowspeeders', 'Open Snow'], true),
  bf1_kam1: map('bf1', kaminoTipoca, 'Kamino', 'Tipoca City', 'Ocean', 'Medium', 'Rain-lashed walkways between domed cloning halls, high over a stormy sea.', ['Infantry', 'Walkways', 'Cloning Halls']),
  bf1_kas1: map('bf1', kashyyykIslands, 'Kashyyyk', 'Islands', 'Jungle', 'Large', 'Wookiee villages on green islands, linked by shallow water and rope bridges.', ['Vehicles', 'Shallow Water', 'Wookiees']),
  bf1_kas2: map('bf1', kashyyykDocks, 'Kashyyyk', 'Docks', 'Jungle', 'Medium', 'A beach landing against wooden walls, with Wookiee docks and treehouses behind them.', ['Beach Landing', 'Sea Wall', 'Wookiees']),
  bf1_nab1: map('bf1', nabooPlains, 'Naboo', 'Plains', 'Jungle', 'Large', 'Rolling green hills and broken Gungan ruins, with battle shields glowing in the distance.', ['Tanks', 'Ruins', 'Gungans']),
  bf1_nab2: map('bf1', nabooTheed, 'Naboo', 'Theed', 'Urban', 'Medium', 'Street fighting over bridges, plazas and palace steps in Naboo’s domed capital.', ['Tanks', 'Plazas', 'Street Fighting']),
  bf1_rhn1: map('bf1', rhenVarHarbor, 'Rhen Var', 'Harbor', 'Snow', 'Medium', 'A frozen bay between ice cliffs, with caves that lead behind the enemy line.', ['Vehicles', 'Ice Caves', 'Frozen Bay']),
  bf1_rhn2: map('bf1', rhenVarCitadel, 'Rhen Var', 'Citadel', 'Snow', 'Close Quarters', 'An ancient stone citadel in the mountains, reached over narrow bridges and icy stairs.', ['Infantry', 'Stone Halls', 'Chokepoints']),
  bf1_yav1: map('bf1', yavinTemple, 'Yavin 4', 'Temple', 'Jungle', 'Medium', 'Jungle paths climb past fallen stones to the steps of a great Massassi temple.', ['Vehicles', 'Ruins', 'Temple Halls']),
  bf1_yav2: map('bf1', yavinArena, 'Yavin 4', 'Arena', 'Jungle', 'Medium', 'An overgrown stone arena where the center is open to fire from every side.', ['Crossfire', 'Ruins', 'High Ground']),

  tat2: map('bf2', mosEisley, 'Tatooine', 'Mos Eisley', 'Urban', 'Medium', 'Fight from door to door through dusty alleys, rooftops and the docking bay.', ['Infantry', 'Alleys', 'Rooftops'], true),
  bf2_cor1: map('bf2', coruscantTemple, 'Coruscant', 'Jedi Temple', 'Interior', 'Close Quarters', 'Marble halls and tall library stacks inside the Jedi Temple, with a balcony over every room.', ['Infantry', 'Library', 'Balconies'], true),
  bf2_dag1: map('bf2', dagobahSwamp, 'Dagobah', 'Swamp', 'Jungle', 'Medium', 'Mist, roots and murky water hide both armies until they are almost on top of each other.', ['Infantry', 'Swamp', 'Low Visibility']),
  bf2_dea1: map('bf2', deathStar, 'Death Star', 'Interior', 'Interior', 'Close Quarters', 'Black corridors, control rooms and a deep shaft inside the Empire’s battle station.', ['Infantry', 'Corridors', 'Chokepoints'], true),
  bf2_end1: map('bf2', endorBunker, 'Endor', 'Bunker', 'Jungle', 'Medium', 'Speeder bikes weave between giant trees on the way to the shield bunker.', ['Speeder Bikes', 'Dense Forest', 'Ewoks']),
  bf2_fel1: map('bf2', feluciaMarsh, 'Felucia', 'Marshland', 'Jungle', 'Large', 'A glowing fungus jungle with shallow marshes, deep shadows and dangerous wildlife.', ['Walkers', 'Glowing Jungle', 'Ambushes']),
  bf2_geo1: map('bf2', geonosisPlains, 'Geonosis', 'Dust Plains', 'Desert', 'Large', 'Walkers and tanks trade fire over open red sand beside a crashed core ship.', ['Walkers', 'Tanks', 'Open Desert']),
  bf2_hot1: map('bf2', hothEchoBase, 'Hoth', 'Echo Base', 'Snow', 'Large', 'Hold the trenches against the walkers, or march on the shield generator and take the base.', ['Walkers', 'Snowspeeders', 'Open Snow'], true),
  bf2_kam1: map('bf2', kaminoTipoca, 'Kamino', 'Tipoca City', 'Ocean', 'Medium', 'Slick platforms and bright cloning halls above an endless storm, with a long way to fall.', ['Infantry', 'Walkways', 'Cloning Halls']),
  bf2_kas2: map('bf2', kashyyykDocks, 'Kashyyyk', 'Docks', 'Jungle', 'Large', 'Landing craft hit the beach while Wookiees hold the sea wall and the docks.', ['Beach Landing', 'Sea Wall', 'Vehicles'], true),
  bf2_mus1: map('bf2', mustafarRefinery, 'Mustafar', 'Refinery', 'Volcanic', 'Close Quarters', 'Narrow catwalks and shielded bridges through a lava refinery, where one wrong step is the last.', ['Infantry', 'Lava', 'Narrow Bridges'], true),
  bf2_myg1: map('bf2', mygeetoCity, 'Mygeeto', 'War-Torn City', 'Urban', 'Large', 'Ruined towers over a frozen highway, with snipers above and armor below.', ['Tanks', 'Snipers', 'Ruins']),
  bf2_nab2: map('bf2', nabooTheed, 'Naboo', 'Theed', 'Urban', 'Medium', 'Canals, arcades and palace steps turn Naboo’s capital into a fight for every street.', ['Tanks', 'Plazas', 'Street Fighting']),
  bf2_pol1: map('bf2', polisMassa, 'Polis Massa', 'Medical Facility', 'Interior', 'Close Quarters', 'Quiet medical bays and tight tunnels inside a mining colony on a barren asteroid.', ['Infantry', 'Medical Bays', 'Tunnels']),
  bf2_tan1: map('bf2', tantiveIv, 'Tantive IV', 'Interior', 'Interior', 'Close Quarters', 'Bright white corridors with a fight at every door of a captured Rebel ship.', ['Infantry', 'Corridors', 'Blast Doors']),
  bf2_tat3: map('bf2', jabbasPalace, 'Tatooine', 'Jabba’s Palace', 'Interior', 'Close Quarters', 'Torchlit halls wind past the throne room and down to the rancor’s pit.', ['Infantry', 'Throne Room', 'Rancor Pit']),
  bf2_uta1: map('bf2', utapauSinkhole, 'Utapau', 'Sinkhole', 'Urban', 'Medium', 'Ledges, caves and bridges on the walls of a giant sinkhole, with a deadly drop below.', ['Infantry', 'Ledges', 'Long Drops']),
  bf2_yav1: map('bf2', yavinTemple, 'Yavin 4', 'Temple', 'Jungle', 'Medium', 'Battle through the jungle and up the temple steps to the old Rebel base.', ['Vehicles', 'Ruins', 'Temple Halls']),

  bf2_spa1: ship(spaceGcw, 'Yavin 4', 'Space Yavin', 'Rebel and Imperial fleets trade broadsides over the jungle moon.'),
  bf2_spa2: ship(spaceCw, 'Coruscant', 'Space Coruscant', 'Fight through the Separatist fleet above the capital of the Republic.'),
  bf2_spa3: ship(spaceCw, 'Kashyyyk', 'Space Kashyyyk', 'Republic and Separatist cruisers clash over the Wookiee homeworld.'),
  bf2_spa4: ship(spaceCw, 'Mustafar', 'Space Mustafar', 'Stop the enemy fleet above the burning rivers of Mustafar.'),
  bf2_spa6: ship(spaceCw, 'Mygeeto', 'Space Mygeeto', 'Starfighters swarm between capital ships over a frozen world.'),
  bf2_spa7: ship(spaceCw, 'Felucia', 'Space Felucia', 'Take a fighter through the flak and break the enemy flagship over Felucia.'),
  bf2_spa8: ship(spaceGcw, 'Hoth', 'Space Hoth', 'The Rebel fleet fights its way past the Imperial blockade of Hoth.'),
  bf2_spa9: ship(spaceGcw, 'Tatooine', 'Space Tatooine', 'Star Destroyers hunt the Rebel fleet above the twin suns’ desert world.'),
};

const ownLabel = ({ planet, arena, terrain }) => (terrain === 'Space' ? arena : `${planet}: ${arena}`);

/** What the page shows of a map. A map this page does not know yet keeps its name and borrows a picture. */
export function mapInfo(id, label) {
  const info = Object.hasOwn(MAP_INFO, id) ? MAP_INFO[id] : null;
  if (info) return { ...info, id, label: ownLabel(info) };
  const name = label || 'New battlefield';
  const [planet, arena] = name.split(': ');
  return {
    id, label: name, game: id?.startsWith('bf1') ? 'bf1' : 'bf2', art: mosEisley, planet: arena ? planet : '', arena: arena || planet,
    terrain: '', scale: '', tagline: '', highlights: [], favorite: false,
  };
}

const terrainIn = (...terrains) => ({ terrain }) => terrains.includes(terrain);
export const MAP_FILTERS = [
  { id: 'all', label: 'All', has: () => true },
  { id: 'favorites', label: 'Fan Favorites', has: ({ favorite }) => favorite },
  { id: 'urban', label: 'Urban', has: terrainIn('Urban', 'Ocean') },
  { id: 'wilderness', label: 'Wilderness', has: terrainIn('Desert', 'Snow', 'Jungle', 'Volcanic') },
  { id: 'space', label: 'Space', has: terrainIn('Space') },
  { id: 'interior', label: 'Interior', has: terrainIn('Interior') },
];

export const MODE_INFO = {
  con: 'Take and hold command posts',
  ctf: 'Take their flag, guard yours',
  '1flag': 'One flag, and both sides want it',
  hunt: 'Soldiers against the locals',
  ass: 'Break the enemy flagship apart',
  eli: 'Every hero against every villain',
  survival: 'Hold out against enemy waves',
  xl: 'Huge armies, first to 350 points',
};

export const ERA_INFO = {
  gcw: { versus: 'Rebel Alliance vs Galactic Empire', short: 'Rebels vs Empire' },
  cw: { versus: 'Galactic Republic vs Separatists', short: 'Republic vs Separatists' },
};

// The planets each side holds when a campaign starts, its base first, as the game's galaxy has them.
export const CONQUEST_INFO = {
  all: { label: 'Rebel Alliance', era: 'gcw', map: 'bf2_hot1', planets: ['Hoth', 'Dagobah', 'Yavin 4'], about: 'Break out from Echo Base and free the galaxy from the Empire.' },
  imp: { label: 'Galactic Empire', era: 'gcw', map: 'bf2_end1', planets: ['Endor', 'Coruscant', 'Mustafar'], about: 'Crush the Rebellion from your base on the forest moon of Endor.' },
  rep: { label: 'Republic', era: 'cw', map: 'bf2_kam1', planets: ['Kamino', 'Coruscant', 'Naboo'], about: 'Lead the clone army out of Kamino and take back the Separatist worlds.' },
  cis: { label: 'Separatists', era: 'cw', map: 'bf2_geo1', planets: ['Geonosis', 'Mustafar', 'Utapau'], about: 'Send the droid army out from Geonosis and bring down the Republic.' },
};
