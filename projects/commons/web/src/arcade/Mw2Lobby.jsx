import React, { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Radio, RadioGroup } from '@/components/ui/radio';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { registerPageAgent } from '@/components/ui/agent';
import { useSupabase } from '../contexts/SupabaseContext';
import { getUrl } from '../api';
import { playerBase } from './playerOrigin';
import { perArcadeAccount } from './perArcadeAccount.jsx';
import { useArcadeLoad } from '../perf/useArcadeLoad.jsx';
import { rememberGame } from './recentGames';
import { SignInGate } from './ArcadeSignIn.jsx';
import LobbyBar from './LobbyBar.jsx';
import {
  ControlsPanel, KICKED, MAP_SETTLE_MS, OpenRooms, copyText, guestNote,
  hostRoom, loadMatch, saveMatch, useMatchRequest, useMatchRoom, useMouse, usePageTitle,
} from './codLobby.jsx';
import { useCouchGamepads } from './useCouchGamepads.js';
import { withMouse } from './mouse.js';
import { canGetFiles } from './bo1Files.js';
import {
  CALLSIGN_EMBLEMS,
  CALLSIGN_TITLES,
  DEFAULT_BARRACKS,
  DEFAULT_CLASSES,
  MW2_BOT_PERSONA_NAMES,
  defaultMw2Loadout,
  formatTaggedName,
  getCallsignTitle,
  getPrestigeInfo,
  getRankTitle,
  getRankXpProgress,
  getWeaponCamo,
  isTetrisAvatarEmblem,
  loadMw2Loadout,
  makeTetrisAvatarEmblem,
  normalizeMw2Loadout,
  recordLaunchedMatch,
  sanitizeClanTag,
  saveMw2Loadout,
  serializeMw2EngineAllClasses,
  serializeMw2EngineLoadout,
  sortedKillstreaks,
  summarizeClass,
  toggleKillstreak,
} from './mw2Loadout.js';
import {
  BarracksPanel,
  CallsignPanel,
  CreateAClassPanel,
  KillstreaksPanel,
  Mw2CallsignCard,
  Mw2Emblem,
  Mw2PrestigeBadge,
  getCallsignCardImage,
} from './Mw2Customization.jsx';
import {
  isMw2SfxEnabled,
  playConfirm,
  playCountdownTick,
  playEquip,
  playMapCycle,
  playTick,
  setMw2SfxEnabled,
  startAmbientBed,
  stopAmbientBed,
} from './mw2Sfx.js';
import mapRust from './assets/mw2-map-rust.webp';
import mapTerminal from './assets/mw2-map-terminal.webp';
import mapHighrise from './assets/mw2-map-highrise.webp';
import mapScrapyard from './assets/mw2-map-scrapyard.webp';
import mapFavela from './assets/mw2-map-favela.webp';
import mapAfghan from './assets/mw2-map-afghan.webp';
import mapEstate from './assets/mw2-map-estate.webp';
import mapUrban from './assets/mw2-map-urban.webp';
import mapQuarry from './assets/mw2-map-quarry.webp';
import mapKarachi from './assets/mw2-map-karachi.webp';
import mapRundown from './assets/mw2-map-rundown.webp';
import mapDerail from './assets/mw2-map-derail.webp';
import mapSnow from './assets/mw2-map-snow.webp';
import mapUnderpass from './assets/mw2-map-underpass.webp';
import mapWasteland from './assets/mw2-map-wasteland.webp';
import mapInvasion from './assets/mw2-map-invasion.webp';
import './halo-lobby.css';
import './cod-lobby.css';
import './mw2-lobby.css';

const MATCH_KEY = 'arcade.mw2.x360.match';
const DEFAULT_CLIENT_URL = '/arcade/mw2/web/';
const PRELOAD_SETTLE_MS = 1200;
// Seconds a Fridge token must still be good for. A match reads files until it ends, so it needs much longer.
const PRELOAD_TOKEN_SECONDS = 15 * 60;
const PLAY_TOKEN_SECONDS = 3 * 3600;
const EXPECTED_FRIDGE_LABELS = ['mw2-web', 'mw2-game', 'mw2-tu6', 'mw2-360'];

export const MW2_MAPS = [
  { id: 'mp_rust', label: 'Rust', callouts: ['Oil Tower', 'Pipe', 'Container', 'Fuel Tank'] },
  { id: 'mp_terminal', label: 'Terminal', callouts: ['Plane Cabin', 'Security', 'Burger Town', 'Cockpit'] },
  { id: 'mp_highrise', label: 'Highrise', callouts: ['Helipad', 'Crane', 'Sub-Basement', 'Offices'] },
  { id: 'mp_boneyard', label: 'Scrapyard', callouts: ['Fuselage', 'Warehouse', 'Loading Dock', 'Tail Section'] },
  { id: 'mp_favela', label: 'Favela', callouts: ['Barber Shop', 'Soccer Field', 'Rooftops', 'Butcher Alley'] },
  { id: 'mp_afghan', label: 'Afghan', callouts: ['C-130 Crash', 'Bunker', 'Poppy Field', 'Cliffside'] },
  { id: 'mp_estate', label: 'Estate', callouts: ['Main Lodge', 'Boathouse', 'Greenhouse', 'Power Station'] },
  { id: 'mp_nightshift', label: 'Skidrow', callouts: ['Tunnel', 'Laundry Room', 'Playground', 'Center Hall'] },
  { id: 'mp_quarry', label: 'Quarry', callouts: ['Catwalk', 'Stone Blocks', 'Loading Bay', 'Office Ridge'] },
  { id: 'mp_checkpoint', label: 'Karachi', callouts: ['Market Square', 'Bus Yard', 'Bridge', 'Hotel Roof'] },
  { id: 'mp_rundown', label: 'Rundown', callouts: ['Center Bridge', 'Gas Station', 'Courtyard', 'Church'] },
  { id: 'mp_derail', label: 'Derail', callouts: ['Wrecked Train', 'Warehouse', 'Gas Station', 'Snow Ridge'] },
  { id: 'mp_subbase', label: 'Sub Base', callouts: ['Drydock', 'Submarine', 'Control Room', 'Snow Roofs'] },
  { id: 'mp_underpass', label: 'Underpass', callouts: ['Overpass', 'Warehouse', 'Muddy Creek', 'Guard Tower'] },
  { id: 'mp_brecourt', label: 'Wasteland', callouts: ['Center Bunker', 'Trench', 'Cemetery', 'Hedge Row'] },
  { id: 'mp_invasion', label: 'Invasion', callouts: ['Palace', 'Embassy', 'Gas Station', 'Bridge'] },
];

const MW2_MAP_IMAGES = {
  mp_rust: mapRust,
  mp_terminal: mapTerminal,
  mp_highrise: mapHighrise,
  mp_boneyard: mapScrapyard,
  mp_favela: mapFavela,
  mp_afghan: mapAfghan,
  mp_estate: mapEstate,
  mp_nightshift: mapUrban,
  mp_quarry: mapQuarry,
  mp_checkpoint: mapKarachi,
  mp_rundown: mapRundown,
  mp_derail: mapDerail,
  mp_subbase: mapSnow,
  mp_underpass: mapUnderpass,
  mp_brecourt: mapWasteland,
  mp_invasion: mapInvasion,
};

const MW2_MAP_DETAILS = {
  mp_rust: {
    size: 'Small',
    subtitle: 'Oil Yard',
    biome: 'desert',
    favorite: true,
    callouts: ['Oil Tower', 'Pipe', 'Container', 'Fuel Tank'],
    description: 'Tiny desert oil yard built for nonstop 1v1s and quickscopes.',
  },
  mp_terminal: {
    size: 'Medium',
    subtitle: 'Airport',
    biome: 'airport',
    favorite: true,
    callouts: ['Plane Cabin', 'Security', 'Burger Town', 'Cockpit'],
    description: 'Iconic airport concourse, cockpit choke points, and tarmac lanes.',
  },
  mp_highrise: {
    size: 'Medium',
    subtitle: 'Rooftops',
    biome: 'rooftop',
    favorite: true,
    callouts: ['Helipad', 'Crane', 'Sub-Basement', 'Offices'],
    description: 'Twin office towers, rooftop helipad, and cross-map sniper sightlines.',
  },
  mp_boneyard: {
    size: 'Small',
    subtitle: 'Airplane Graveyard',
    biome: 'desert',
    favorite: true,
    callouts: ['Fuselage', 'Warehouse', 'Loading Dock', 'Tail Section'],
    description: 'Fast-paced fuselage lanes and tight warehouse flanks.',
  },
  mp_favela: {
    size: 'Medium',
    subtitle: 'Tight Alleys',
    biome: 'favela',
    favorite: true,
    callouts: ['Barber Shop', 'Soccer Field', 'Rooftops', 'Butcher Alley'],
    description: 'Vertical hillside alleys, rooftops, and close-quarters ambushes.',
  },
  mp_afghan: {
    size: 'Large',
    subtitle: 'Crash Site',
    biome: 'desert',
    favorite: true,
    callouts: ['C-130 Crash', 'Bunker', 'Poppy Field', 'Cliffside'],
    description: 'C-130 desert crater ringed by bunker cliffs and poppy fields.',
  },
  mp_estate: {
    size: 'Large',
    subtitle: 'Woods & Cabin',
    biome: 'forest',
    favorite: false,
    callouts: ['Main Lodge', 'Boathouse', 'Greenhouse', 'Power Station'],
    description: 'Hillside lodge overlooking forested approaches and a boathouse.',
  },
  mp_nightshift: {
    size: 'Medium',
    subtitle: 'Urban Flats',
    biome: 'urban',
    favorite: false,
    callouts: ['Tunnel', 'Laundry Room', 'Playground', 'Center Hall'],
    description: 'Run-down apartments, central corridor fights, and alley flanks.',
  },
  mp_quarry: {
    size: 'Large',
    subtitle: 'Stone Pit',
    biome: 'urban',
    favorite: false,
    callouts: ['Catwalk', 'Stone Blocks', 'Loading Bay', 'Office Ridge'],
    description: 'Multi-level limestone blocks, industrial catwalks, and loading bays.',
  },
  mp_checkpoint: {
    size: 'Medium',
    subtitle: 'Market Rooftops',
    biome: 'favela',
    favorite: false,
    callouts: ['Market Square', 'Bus Yard', 'Bridge', 'Hotel Roof'],
    description: 'Layered brick courtyards, rooftops, and tight street corners.',
  },
  mp_rundown: {
    size: 'Medium',
    subtitle: 'River Bridges',
    biome: 'forest',
    favorite: false,
    callouts: ['Center Bridge', 'Gas Station', 'Courtyard', 'Church'],
    description: 'Village split by a canal with three contested bridge crossings.',
  },
  mp_derail: {
    size: 'Large',
    subtitle: 'Snow Train',
    biome: 'snow',
    favorite: false,
    callouts: ['Wrecked Train', 'Warehouse', 'Gas Station', 'Snow Ridge'],
    description: 'Wrecked freight train across a wide snowy valley for long-range fights.',
  },
  mp_subbase: {
    size: 'Medium',
    subtitle: 'Snowy Docks',
    biome: 'snow',
    favorite: false,
    callouts: ['Drydock', 'Submarine', 'Control Room', 'Snow Roofs'],
    description: 'Russian naval yard with submarine drydocks and snowy roofs.',
  },
  mp_underpass: {
    size: 'Medium',
    subtitle: 'Rainy Highway',
    biome: 'rain',
    favorite: false,
    callouts: ['Overpass', 'Warehouse', 'Muddy Creek', 'Guard Tower'],
    description: 'Overcast viaducts, muddy embankments, and elevated sightlines.',
  },
  mp_brecourt: {
    size: 'Large',
    subtitle: 'Open Snipers',
    biome: 'forest',
    favorite: false,
    callouts: ['Center Bunker', 'Trench', 'Cemetery', 'Hedge Row'],
    description: 'Wide grassy fields, sniper hedges, and a frantic center bunker.',
  },
  mp_invasion: {
    size: 'Medium',
    subtitle: 'Desert Town',
    biome: 'desert',
    favorite: false,
    callouts: ['Palace', 'Embassy', 'Gas Station', 'Bridge'],
    description: 'Bombed-out city streets, palace courtyard, and clear lane control.',
  },
};

const DEFAULT_MAP_DETAIL = {
  size: 'Medium',
  subtitle: 'Classic Map',
  biome: 'urban',
  favorite: false,
  callouts: ['Alpha', 'Bravo', 'Charlie', 'Overlook'],
  description: 'Classic Modern Warfare 2 multiplayer battleground.',
};

const GAMETYPE_DESCRIPTIONS = {
  war: 'Two teams. First to 75 kills wins.',
  dm: 'Every player for themselves.',
  dom: 'Capture and hold A, B, and C flags.',
  sd: 'One life per round. Plant or defuse.',
};

const MAP_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'favorites', label: 'Fan Favorites' },
  { id: 'small', label: 'Small' },
  { id: 'medium', label: 'Medium' },
  { id: 'large', label: 'Large' },
];

const BOT_PRESETS = [0, 1, 2, 4, 6, 8, 11, 14, 17];

const BOT_DIFFICULTIES = [
  { id: 'mixed', label: 'Mixed', subtitle: 'Pub lobby variance' },
  { id: 'recruit', label: 'Recruit' },
  { id: 'regular', label: 'Regular' },
  { id: 'hardened', label: 'Hardened' },
  { id: 'veteran', label: 'Veteran' },
];

const CLASSIC_PRESETS = [
  {
    id: '1v1-rust-quickscopes',
    label: '1v1 Rust Quickscopes',
    detail: 'Rust · FFA · 1 Veteran Bot',
    patch: { map: 'mp_rust', gametype: 'dm', bots: 1, bot_difficulty: 'veteran' },
    localPlayers: 1,
  },
  {
    id: '6v6-terminal-tdm',
    label: '6v6 Terminal TDM',
    detail: 'Terminal · TDM · 11 Regular',
    patch: { map: 'mp_terminal', gametype: 'war', bots: 11, bot_difficulty: 'regular' },
    localPlayers: 1,
  },
  {
    id: 'highrise-snipers',
    label: 'Highrise Snipers',
    detail: 'Highrise · TDM · 6 Hardened',
    patch: { map: 'mp_highrise', gametype: 'war', bots: 6, bot_difficulty: 'hardened' },
    localPlayers: 1,
  },
  {
    id: 'favela-domination',
    label: 'Favela Domination',
    detail: 'Favela · Dom · 8 Hardened',
    patch: { map: 'mp_favela', gametype: 'dom', bots: 8, bot_difficulty: 'hardened' },
    localPlayers: 1,
  },
  {
    id: '4p-split-screen',
    label: '4P Split-Screen',
    detail: 'Rust · 4P Couch · 4 Bots',
    patch: { map: 'mp_rust', gametype: 'dm', bots: 4, bot_difficulty: 'regular' },
    localPlayers: 4,
  },
];

const BOT_PERSONA_PROFILES = {
  Ghost_141: {
    id: 'ghost-141',
    faction: 'tf141',
    prestige: 10,
    rank: 70,
    callsign: { clanTag: '141', titleId: 'ghost-141', emblemId: 'prestige-skull' },
    favoriteClass: 'ACR (Red Tiger) · Cold-Blooded Pro · Ninja Pro',
  },
  Soap_MacTavish: {
    id: 'soap-mactavish',
    faction: 'tf141',
    prestige: 7,
    rank: 70,
    callsign: { clanTag: '141', titleId: 'task-force', emblemId: 'crossed-knives' },
    favoriteClass: 'M4A1 (Woodland) · Sleight of Hand Pro · Commando Pro',
  },
  Capt_Price: {
    id: 'capt-price',
    faction: 'tf141',
    prestige: 9,
    rank: 70,
    callsign: { clanTag: 'SAS', titleId: 'veteran', emblemId: 'star' },
    favoriteClass: 'SCAR-H (Fall) · Stopping Power Pro · SitRep Pro',
  },
  Makarov_RU: {
    id: 'makarov-ru',
    faction: 'spetsnaz',
    prestige: 10,
    rank: 70,
    callsign: { clanTag: 'USSR', titleId: 'ac130-above', emblemId: 'ac130-gunship' },
    favoriteClass: 'FAMAS (Fall) · Stopping Power Pro · Hardline Pro',
  },
  Yuri_Spetsnaz: {
    id: 'yuri-spetsnaz',
    faction: 'spetsnaz',
    prestige: 6,
    rank: 66,
    callsign: { clanTag: 'SPZ', titleId: 'headshots', emblemId: 'skull' },
    favoriteClass: 'UMP45 (Red Tiger) · Lightweight Pro · Ninja Pro',
  },
  Viktor_Z: {
    id: 'viktor-z',
    faction: 'spetsnaz',
    prestige: 8,
    rank: 70,
    callsign: { clanTag: 'RU', titleId: 'intervention', emblemId: 'radiation' },
    favoriteClass: 'Intervention (Blue Tiger) · Sleight of Hand Pro · Steady Aim Pro',
  },
  Roach_TF141: {
    id: 'roach-tf141',
    faction: 'tf141',
    prestige: 4,
    rank: 58,
    callsign: { clanTag: '141', titleId: 'snow-patrol', emblemId: 'shield' },
    favoriteClass: 'FAMAS (Arctic) · Marathon Pro · Steady Aim Pro',
  },
  Gaz_SAS: {
    id: 'gaz-sas',
    faction: 'tf141',
    prestige: 6,
    rank: 67,
    callsign: { clanTag: 'SAS', titleId: 'joint-ops', emblemId: 'claymore' },
    favoriteClass: 'MP5K (Urban) · Sleight of Hand Pro · Ninja Pro',
  },
  Shepherd_6: {
    id: 'shepherd-6',
    faction: 'tf141',
    prestige: 10,
    rank: 70,
    callsign: { clanTag: 'GEN', titleId: 'gold-deagle', emblemId: 'gold-deagle' },
    favoriteClass: 'ACR (Desert) · Stopping Power Pro · SitRep Pro',
  },
  Nikolai_RU: {
    id: 'nikolai-ru',
    faction: 'spetsnaz',
    prestige: 5,
    rank: 62,
    callsign: { clanTag: 'AIR', titleId: 'prestige-master', emblemId: 'wings' },
    favoriteClass: 'M4A1 (Digital) · Bling Pro · Hardline Pro',
  },
  Frost_Delta: {
    id: 'frost-delta',
    faction: 'tf141',
    prestige: 5,
    rank: 64,
    callsign: { clanTag: 'DLTA', titleId: 'airborne', emblemId: 'heartbeat' },
    favoriteClass: 'SCAR-H (Arctic) · Scavenger Pro · Stopping Power Pro',
  },
  Sandman_01: {
    id: 'sandman-01',
    faction: 'tf141',
    prestige: 8,
    rank: 70,
    callsign: { clanTag: 'DLTA', titleId: 'all-pro', emblemId: 'lightning' },
    favoriteClass: 'M4A1 (Desert) · Bling Pro · Stopping Power Pro',
  },
  Grinch_TF: {
    id: 'grinch-tf',
    faction: 'tf141',
    prestige: 3,
    rank: 54,
    callsign: { clanTag: 'TF', titleId: 'quickscoper', emblemId: 'crosshair' },
    favoriteClass: 'Intervention (Fall) · Sleight of Hand Pro · Steady Aim Pro',
  },
  Truck_TF: {
    id: 'truck-tf',
    faction: 'tf141',
    prestige: 2,
    rank: 47,
    callsign: { clanTag: 'TF', titleId: 'blunt-trauma', emblemId: 'riot-shield' },
    favoriteClass: 'TAR-21 (Desert) · Scavenger Pro · Hardline Pro',
  },
  Ozone_141: {
    id: 'ozone-141',
    faction: 'tf141',
    prestige: 4,
    rank: 60,
    callsign: { clanTag: '141', titleId: 'clutch', emblemId: 'helicopter' },
    favoriteClass: 'UMP45 (Digital) · Marathon Pro · Lightweight Pro',
  },
  Archer_TF: {
    id: 'archer-tf',
    faction: 'tf141',
    prestige: 7,
    rank: 70,
    callsign: { clanTag: 'TF', titleId: 'ghost-ops', emblemId: 'throwing-knife' },
    favoriteClass: 'Intervention (Woodland) · Bling Pro · Cold-Blooded Pro',
  },
  Toad_TF: {
    id: 'toad-tf',
    faction: 'tf141',
    prestige: 1,
    rank: 42,
    callsign: { clanTag: 'TF', titleId: 'terminal-velocity', emblemId: 'c4' },
    favoriteClass: 'UMP45 (Urban) · Marathon Pro · Commando Pro',
  },
};

const ALL_BOT_PERSONAS = MW2_BOT_PERSONA_NAMES.map((name) => ({
  name,
  ...BOT_PERSONA_PROFILES[name],
}));

// Shows the personas that the game gets, each one once. Most are Task Force 141, so a big lobby lends some to Spetsnaz.
function assignBotPersonas(factions) {
  const personas = ALL_BOT_PERSONAS.slice(0, factions.length);
  const pools = {
    tf141: personas.filter((p) => p.faction === 'tf141'),
    spetsnaz: personas.filter((p) => p.faction === 'spetsnaz'),
  };
  return factions.map((faction) => (
    pools[faction].shift() || pools[faction === 'tf141' ? 'spetsnaz' : 'tf141'].pop()
  ));
}

const MENU_ITEMS = [
  { id: 'lobby', label: 'Lobby' },
  { id: 'map-mode', label: 'Map & Mode' },
  { id: 'rules', label: 'Match Rules' },
  { id: 'classes', label: 'Create a Class' },
  { id: 'killstreaks', label: 'Killstreaks' },
  { id: 'callsign', label: 'Callsign' },
  { id: 'barracks', label: 'Barracks' },
  { id: 'controls', label: 'Controls' },
  { id: 'desktop', label: 'PC App' },
];

const DEFAULT_META = {
  maps: MW2_MAPS,
  gametypes: [
    { id: 'war', label: 'Team Deathmatch' },
    { id: 'dm', label: 'Free-for-All' },
    { id: 'dom', label: 'Domination' },
    { id: 'sd', label: 'Search & Destroy' },
  ],
  bot_difficulties: BOT_DIFFICULTIES,
  max_bots: MW2_BOT_PERSONA_NAMES.length,
  max_players: 18,
  default_map: 'mp_rust',
  client_url: DEFAULT_CLIENT_URL,
};

const DEFAULT_SETTINGS = {
  map: 'mp_rust',
  gametype: 'war',
  bots: 11,
  bot_difficulty: 'mixed',
};

const LOCAL_PLAYERS = [
  { id: 1, label: '1P Solo' },
  { id: 2, label: '2P Split' },
  { id: 3, label: '3P Split' },
  { id: 4, label: '4P Split' },
];

const KEYS = [
  ['Move', 'W A S D'],
  ['Look', 'Mouse'],
  ['Fire', 'Left click'],
  ['Aim down sights', 'Right click'],
  ['Jump', 'Space'],
  ['Sprint / Hold breath', 'Shift'],
  ['Crouch / Prone', 'C'],
  ['Reload / Use', 'R / F'],
  ['Melee', 'V / E'],
  ['Lethal / Tactical', 'G / Q'],
  ['Switch weapon', '1 / 2 / Wheel'],
  ['Scoreboard', 'Tab'],
  ['Pause / Free mouse', 'Esc'],
];

const MENU_KEYS = [
  ['Navigate', 'Arrow Keys / WASD'],
  ['Select', 'Enter / Space'],
  ['Back', 'Esc / Backspace'],
  ['Switch tabs', 'Q / E or [ / ]'],
  ['Perf & Trace Overlay', 'F9'],
];

function fitSettings(meta, saved) {
  const merged = { ...DEFAULT_SETTINGS, ...saved };
  const map = meta.maps.some((m) => m.id === merged.map) ? merged.map : (meta.default_map || meta.maps[0]?.id || 'mp_rust');
  const gametype = meta.gametypes.some((g) => g.id === merged.gametype) ? merged.gametype : meta.gametypes[0].id;
  const rawBots = typeof merged.bots === 'number' && Number.isFinite(merged.bots) ? Math.trunc(merged.bots) : DEFAULT_SETTINGS.bots;
  const bots = Math.max(0, Math.min(meta.max_bots, rawBots));
  const bot_difficulty = meta.bot_difficulties.some((d) => d.id === merged.bot_difficulty)
    ? merged.bot_difficulty
    : (meta.bot_difficulties[0]?.id || DEFAULT_SETTINGS.bot_difficulty);
  return { map, gametype, bots, bot_difficulty };
}

export function buildMw2LaunchUrl(baseUrl, {
  roomCode,
  wsUrl,
  settings = null,
  isHost = false,
  players = 1,
  localPlayers = 1,
  name = '',
  loadout = '',
  classes = '',
  botNames = '',
  fridge = null,
  apiOrigin = '',
}) {
  const trimmed = (baseUrl || '').trim();
  if (!trimmed) return null;
  let target;
  try {
    target = new URL(trimmed, apiOrigin || window.location.origin);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null;
  target.searchParams.set('room', roomCode);
  if (wsUrl) {
    target.searchParams.set('ws', wsUrl);
    target.searchParams.set('net_cozy_relay_url', wsUrl);
  }
  target.searchParams.set('autostart', '1');
  if (settings) {
    target.searchParams.set('match', isHost ? 'host' : 'join');
    target.searchParams.set('map', settings.map);
    target.searchParams.set('gametype', settings.gametype || 'war');
    const rawBots = typeof settings.bots === 'number' && Number.isFinite(settings.bots) ? Math.max(0, Math.trunc(settings.bots)) : 0;
    target.searchParams.set('bots', String(rawBots));
    target.searchParams.set('bot_difficulty', settings.bot_difficulty || DEFAULT_SETTINGS.bot_difficulty);
    target.searchParams.set('players', String(Math.max(1, Math.trunc(Number(players)) || 1)));
    const local = Math.max(1, Math.min(4, Math.trunc(Number(localPlayers)) || 1));
    if (local > 1) {
      target.searchParams.set('local_players', String(local));
      target.searchParams.set('splitscreen', '1');
    }
  }
  if (fridge?.token && fridge?.game_url) {
    const hash = new URLSearchParams();
    hash.set('fridge_token', fridge.token);
    hash.set('web_game_url', fridge.game_url);
    if (fridge.update_url) hash.set('web_update_url', fridge.update_url);
    if (name) hash.set('name', name);
    const serializedLoadout = typeof loadout === 'string'
      ? loadout.trim()
      : (loadout && typeof loadout === 'object' ? serializeMw2EngineLoadout(loadout) : '');
    if (serializedLoadout) hash.set('loadout', serializedLoadout);
    const serializedClasses = classes
      || (loadout && typeof loadout === 'object' ? serializeMw2EngineAllClasses(loadout) : '');
    if (serializedClasses) hash.set('classes', serializedClasses);
    const resolvedBotNames = Array.isArray(botNames)
      ? botNames.filter(Boolean).join(',')
      : String(botNames || '').trim();
    if (resolvedBotNames) hash.set('bot_names', resolvedBotNames);
    target.hash = hash.toString();
  }
  return target.toString();
}

const lastsFor = (minted, seconds) => Boolean(minted?.token) && minted.expires_at * 1000 - Date.now() > seconds * 1000;

/** Fills the game page's own browser cache with the selected map through a hidden page on the API's origin. */
function useMw2Preload({ api, request, map }) {
  const [frame, setFrame] = useState(null);
  const [progress, setProgress] = useState(null);
  const frameRef = useRef(null);
  const mintedRef = useRef(null);
  const mintingRef = useRef(null);

  const freshToken = useCallback((seconds) => (
    lastsFor(mintedRef.current, seconds) ? mintedRef.current.token : ''
  ), []);

  useEffect(() => {
    if (!map) return undefined;
    let left = false;
    const id = setTimeout(async () => {
      try {
        if (!freshToken(PRELOAD_TOKEN_SECONDS)) {
          mintingRef.current ??= request('mw2/fridge/token', 'POST').finally(() => { mintingRef.current = null; });
          mintedRef.current = await mintingRef.current;
        }
      } catch {
        return;
      }
      const token = freshToken(PRELOAD_TOKEN_SECONDS);
      if (left || !token) return;
      setFrame({
        map,
        src: `${api}/arcade/mw2/web/preload?map=${encodeURIComponent(map)}#${new URLSearchParams({ fridge_token: token })}`,
      });
    }, PRELOAD_SETTLE_MS);
    return () => {
      left = true;
      clearTimeout(id);
      setFrame(null);
      setProgress(null);
    };
  }, [api, request, map, freshToken]);

  useEffect(() => {
    const { origin } = new URL(api, window.location.origin);
    const hear = ({ source, origin: from, data }) => {
      if (from !== origin || !frameRef.current || source !== frameRef.current.contentWindow) return;
      if (data?.type !== 'cozy-mw2-preload' || ![data.cachedMb, data.totalMb].every(Number.isFinite)) return;
      setProgress({
        map: data.map,
        cachedMb: data.cachedMb,
        totalMb: data.totalMb,
        done: data.done === true,
        ready: data.done === true && data.wasmReady === true && data.totalMb > 0 && data.cachedMb >= data.totalMb - 0.5,
      });
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [api]);

  return {
    freshToken,
    progress: map && progress?.map === map ? progress : null,
    // Not shown for a launch or for another map, even in the render before the effect above has cleaned up.
    frame: map && frame?.map === map && (
      <iframe
        ref={frameRef}
        key={frame.src}
        src={frame.src}
        title="Modern Warfare 2 background cache"
        className="mw2-preload-frame"
        width="0"
        height="0"
        aria-hidden="true"
        tabIndex={-1}
        referrerPolicy="strict-origin"
      />
    ),
  };
}

function cacheLabel(progress, mapLabel) {
  if (!progress) return '';
  if (progress.ready) return `${mapLabel} cached · Fast launch`;
  // Part of it could not be stored. The game downloads the rest itself.
  if (progress.done) return '';
  if (!progress.totalMb) return `Caching ${mapLabel}…`;
  return `Caching ${mapLabel} · ${Math.round(progress.cachedMb)} / ${Math.round(progress.totalMb)} MB`;
}

function buildDesktopCommand(room, localPlayers) {
  const parts = [
    '.\\mw2mp.exe',
    '--game_data_root=C:\\mw2-data\\game',
    '--update_data_root=C:\\mw2-data\\update',
    '--mw2mp_mod=bot_warfare',
  ];
  if (localPlayers > 1) parts.push(`--offline_user_count=${localPlayers}`);
  if (room?.relay?.url) parts.push(`--net_cozy_relay_url="${room.relay.url}"`);
  return parts.join(' ');
}

function enrichMap(map) {
  return {
    ...DEFAULT_MAP_DETAIL,
    ...MW2_MAP_DETAILS[map.id],
    image: MW2_MAP_IMAGES[map.id] || mapUrban,
    ...map,
    callouts: map.callouts || MW2_MAP_DETAILS[map.id]?.callouts || DEFAULT_MAP_DETAIL.callouts,
  };
}

const VALID_SYNC_TITLES = new Set(CALLSIGN_TITLES.map((t) => t.id));
const VALID_SYNC_EMBLEMS = new Set(CALLSIGN_EMBLEMS.map((e) => e.id));

function normalizeMemberCallsign(raw, fallback) {
  if (!raw || typeof raw !== 'object') return null;
  const rawTitle = raw.title_id ?? raw.titleId;
  const rawEmblem = raw.emblem_id ?? raw.emblemId;
  const titleId = VALID_SYNC_TITLES.has(rawTitle) ? rawTitle : fallback.callsign.titleId;
  const emblemId = (VALID_SYNC_EMBLEMS.has(rawEmblem) || isTetrisAvatarEmblem(rawEmblem))
    ? rawEmblem
    : fallback.callsign.emblemId;
  const clanTag = sanitizeClanTag(raw.clan_tag ?? raw.clanTag ?? '');
  const prestige = Number.isInteger(raw.prestige)
    ? Math.max(0, Math.min(10, raw.prestige))
    : fallback.prestige;
  const rank = Number.isInteger(raw.rank)
    ? Math.max(1, Math.min(70, raw.rank))
    : fallback.rank;
  return {
    prestige,
    rank,
    callsign: { clanTag, titleId, emblemId },
  };
}

function SignalBars({ active = true }) {
  return (
    <span className={`mw2-signal ${active ? 'is-ready' : ''}`} aria-hidden="true">
      <i /><i /><i /><i />
    </span>
  );
}

function SfxIcon({ enabled }) {
  return (
    <svg viewBox="0 0 20 20" className="mw2-sfx-icon" aria-hidden="true" fill="none">
      <path d="M3 7.5h3.4L11 4v12l-4.6-3.5H3z" fill="currentColor" />
      {enabled ? (
        <>
          <path d="M13.5 7.2a3.8 3.8 0 0 1 0 5.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M15.8 5a6.6 6.6 0 0 1 0 10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.72" />
        </>
      ) : (
        <path d="M13.5 7.5l4 5m0-5l-4 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      )}
    </svg>
  );
}

function RailReadiness({ status, warming, onWarm, disabled, cacheText }) {
  if (status === null) {
    return (
      <div className="mw2-rail-status">
        <span className="mw2-ready-state">
          <span className="halo-dot" aria-hidden="true" />
          Checking game files…
        </span>
      </div>
    );
  }
  if (status.reason === 'unavailable' || status.reason === 'fridge_unavailable') {
    return (
      <div className="mw2-rail-status">
        <span className="mw2-ready-state">
          <span className="halo-dot" aria-hidden="true" />
          Could not check game files. Retrying…
        </span>
      </div>
    );
  }
  if (!status.ready) {
    return (
      <div className="mw2-rail-status mw2-rail-status-warn">
        <p>
          <span className="halo-dot cod-dot" aria-hidden="true" />
          Modern Warfare 2 is not in your Cozy Fridge yet. Freeze your own copy under one of{' '}
          <code>{EXPECTED_FRIDGE_LABELS.join(', ')}</code> to play in your browser.
        </p>
      </div>
    );
  }
  return (
    <div className="mw2-rail-status">
      <span className="mw2-ready-state">
        <span className="halo-dot ok" aria-hidden="true" />
        Ready to play
      </span>
      {cacheText && <span className="mw2-cache-state">{cacheText}</span>}
      <button type="button" className="halo-btn mw2-preload-btn" onClick={onWarm} disabled={disabled || warming}>
        {warming ? 'Preloading…' : 'Preload map'}
      </button>
    </div>
  );
}

function SplitScreenPicker({
  localPlayers,
  maxLocalPlayers,
  busy,
  padsConnected,
  pads,
  onChange,
}) {
  return (
    <div className="mw2-control-row">
      <div className="mw2-control-label-row">
        <span className="mw2-control-label">Couch Split-Screen (1P–4P)</span>
        {padsConnected && (
          <span className="mw2-pad-badge" role="status">
            {pads.length} {pads.length === 1 ? 'controller' : 'controllers'} connected
          </span>
        )}
      </div>
      <SegmentedControl
        className="mw2-seg"
        aria-label="Players on this screen"
        value={String(localPlayers)}
        disabled={busy}
        onValueChange={(next) => { if (next) onChange(Number(next)); }}
      >
        {LOCAL_PLAYERS.map((opt) => (
          <SegmentedControlItem
            key={opt.id}
            value={String(opt.id)}
            disabled={opt.id > maxLocalPlayers && opt.id !== localPlayers}
          >
            {opt.label}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      <p className="mw2-control-help">
        Plug in controllers to play up to 4-player couch split-screen on one device.
      </p>
    </div>
  );
}

function PresetStrip({ disabled, onApply, activePresetId = '' }) {
  return (
    <div className="mw2-preset-wrap">
      <span className="mw2-preset-kicker">Classic MW2 Presets</span>
      <div className="mw2-preset-bar" role="group" aria-label="Classic MW2 presets">
        {CLASSIC_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="mw2-preset-btn"
            aria-pressed={activePresetId === preset.id}
            disabled={disabled}
            onClick={() => onApply(preset)}
          >
            <strong>{preset.label}</strong>
            <span>{preset.detail}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Mw2Lobby({ session, navigateTo = (url) => window.location.assign(url) }) {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { supabase } = useSupabase();
  const api = getUrl().replace(/\/+$/, '');
  const account = session?.user.id;
  const request = useMatchRequest(supabase, account);
  const mouse = useMouse(request, account, 'mw2');
  const { begin: beginLoad, stamp } = useArcadeLoad(session, 'shooter');
  const [meta, setMeta] = useState(null);
  const [arcadePkg, setArcadePkg] = useState(null);
  const [arcadePlayer, setArcadePlayer] = useState(null);
  const [rooms, setRooms] = useState([]);
  const [fridgeStatus, setFridgeStatus] = useState(null);
  const [warming, setWarming] = useState(false);
  const [localPlayers, setLocalPlayers] = useState(1);
  const [mapFilter, setMapFilter] = useState('all');
  const [activeTab, setActiveTab] = useState('lobby');
  const [selectedRosterKey, setSelectedRosterKey] = useState(null);
  const [sfxEnabled, setSfxEnabled] = useState(() => isMw2SfxEnabled());
  const [draft, setDraft] = useState(() => loadMatch(MATCH_KEY));
  const [loadout, setLoadout] = useState(() => (account ? loadMw2Loadout(account) : defaultMw2Loadout()));
  const [listError, setListError] = useState('');
  const [toast, setToast] = useState('');
  const [desktopCopied, setDesktopCopied] = useState(false);
  const [launching, setLaunching] = useState(false);
  const hydratedAccountRef = useRef(account || null);
  const warmedRef = useRef('');
  const sentPlayersRef = useRef(null);
  const sentCallsignRef = useRef({ code: null, sig: '' });
  const copyTimerRef = useRef(null);
  const focusFrameRef = useRef(null);
  const rootRef = useRef(null);

  useEffect(() => () => {
    stopAmbientBed();
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (focusFrameRef.current != null) cancelAnimationFrame(focusFrameRef.current);
  }, []);

  useEffect(() => {
    if (!account) {
      hydratedAccountRef.current = null;
      setLoadout(defaultMw2Loadout());
      return;
    }
    if (hydratedAccountRef.current === account) return;
    hydratedAccountRef.current = account;
    setLoadout(loadMw2Loadout(account));
  }, [account]);

  const roomPath = account && code ? `mw2/rooms/${encodeURIComponent(code)}` : '';
  const { room, setRoom, roomProblem, error, busy, run, retry, leave } = useMatchRoom(roomPath, request, 2000);

  usePageTitle('Modern Warfare 2');
  useEffect(() => registerPageAgent(), []);

  const rules = meta || DEFAULT_META;
  const settings = room ? room.settings : fitSettings(rules, draft);
  const canEdit = !room || room.is_host;
  const fridgeReady = Boolean(fridgeStatus?.ready);

  const updateLoadout = useCallback((updater) => {
    setLoadout((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (!account || hydratedAccountRef.current !== account) {
        return normalizeMw2Loadout(next);
      }
      return saveMw2Loadout(account, next);
    });
  }, [account]);

  const switchTabFromShortcut = useCallback((nextTab) => {
    playTick();
    setActiveTab(nextTab);
    if (focusFrameRef.current != null) cancelAnimationFrame(focusFrameRef.current);
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null;
      const tab = rootRef.current?.querySelector('.mw2-menu-list [role="tab"][data-selected]')
        || rootRef.current?.querySelector('.mw2-menu-list [role="tab"][aria-selected="true"]');
      tab?.focus();
    });
  }, []);

  const toggleSfx = useCallback(() => {
    setSfxEnabled((prev) => {
      const next = setMw2SfxEnabled(!prev);
      if (next) {
        playTick();
        startAmbientBed();
      } else {
        stopAmbientBed();
      }
      return next;
    });
  }, []);

  const ensureAmbientOnGesture = useCallback(() => {
    if (sfxEnabled) startAmbientBed();
  }, [sfxEnabled]);

  const avatarBase = arcadePkg?.avatar_base ? playerBase() + arcadePkg.avatar_base : null;
  const tetrisAvatars = useMemo(
    () => (Array.isArray(arcadePkg?.avatars)
      ? arcadePkg.avatars.filter((f) => Boolean(makeTetrisAvatarEmblem(f)))
      : []),
    [arcadePkg],
  );
  const arcadeProfileAvatar = typeof arcadePlayer?.avatar === 'string' && makeTetrisAvatarEmblem(arcadePlayer.avatar)
    ? arcadePlayer.avatar.trim()
    : '';

  const enrichedMaps = useMemo(() => rules.maps.map(enrichMap), [rules.maps]);

  const mapLabelById = useMemo(
    () => Object.fromEntries(enrichedMaps.map((m) => [m.id, m.label])),
    [enrichedMaps],
  );

  const filteredMaps = useMemo(() => {
    if (mapFilter === 'favorites') return enrichedMaps.filter((m) => m.favorite);
    if (mapFilter === 'small') return enrichedMaps.filter((m) => m.size === 'Small');
    if (mapFilter === 'medium') return enrichedMaps.filter((m) => m.size === 'Medium');
    if (mapFilter === 'large') return enrichedMaps.filter((m) => m.size === 'Large');
    return enrichedMaps;
  }, [enrichedMaps, mapFilter]);

  const selectedMap = useMemo(() => {
    const found = enrichedMaps.find((m) => m.id === settings.map);
    if (found) return found;
    return enrichMap({ id: settings.map, label: settings.map_label || settings.map });
  }, [enrichedMaps, settings.map, settings.map_label]);

  const selectedModeLabel = settings.gametype_label
    || rules.gametypes.find((g) => g.id === settings.gametype)?.label
    || 'Team Deathmatch';

  const selectedDifficultyLabel = settings.bot_difficulty_label
    || rules.bot_difficulties.find((d) => d.id === settings.bot_difficulty)?.label
    || 'Mixed';
  const difficultySubtitle = BOT_DIFFICULTIES.find((d) => d.id === settings.bot_difficulty)?.subtitle;

  const botOptions = useMemo(() => {
    const max = rules.max_bots ?? MW2_BOT_PERSONA_NAMES.length;
    const values = new Set(BOT_PRESETS.filter((n) => n <= max));
    if (typeof settings.bots === 'number' && settings.bots >= 0 && settings.bots <= max) {
      values.add(settings.bots);
    }
    return [...values].sort((a, b) => a - b);
  }, [rules.max_bots, settings.bots]);

  useEffect(() => {
    if (!account) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let haveMeta = false;
    let id;
    const refresh = async () => {
      if (loading || document.hidden) return;
      loading = true;
      try {
        if (!haveMeta) {
          const next = await request('mw2/meta', 'GET', undefined, signal);
          setMeta(next);
          haveMeta = true;
        }
        if (code) clearInterval(id);
        else {
          const list = await request('mw2/rooms', 'GET', undefined, signal);
          setRooms(list.rooms || []);
        }
        setListError('');
      } catch (err) {
        if (signal.aborted) return;
        setListError(err.message);
        if (code) {
          clearInterval(id);
          id = setInterval(refresh, 4000);
        }
      } finally {
        loading = false;
      }
    };
    const onReturn = () => {
      if (document.hidden) return;
      haveMeta = false;
      refresh();
    };
    if (!code) id = setInterval(refresh, 4000);
    refresh();
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      controller.abort();
      clearInterval(id);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [account, code, request]);

  useEffect(() => {
    if (!account) {
      setArcadePkg(null);
      setArcadePlayer(null);
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([
      request('package', 'GET', undefined, signal).catch(() => null),
      request('player', 'GET', undefined, signal).catch(() => null),
    ]).then(([pkg, player]) => {
      if (signal.aborted) return;
      setArcadePkg(pkg && typeof pkg === 'object' ? pkg : null);
      setArcadePlayer(player && typeof player === 'object' ? player : null);
    });
    return () => controller.abort();
  }, [account, request]);

  useEffect(() => {
    if (!account || hydratedAccountRef.current !== account) return;
    if (!avatarBase || !arcadeProfileAvatar) return;
    const defaultTf = makeTetrisAvatarEmblem(arcadeProfileAvatar);
    if (!defaultTf) return;
    updateLoadout((prev) => {
      if (prev.callsign?.emblemCustomized || prev.callsign?.emblemId === defaultTf) return prev;
      return {
        ...prev,
        callsign: { ...prev.callsign, emblemId: defaultTf, emblemCustomized: false },
      };
    });
  }, [account, avatarBase, arcadeProfileAvatar, updateLoadout]);

  useEffect(() => {
    if (!account) {
      setFridgeStatus(null);
      return undefined;
    }
    let cancelled = false;
    let id = null;
    const check = async () => {
      const status = await request('mw2/fridge/status').catch(() => ({ ready: false, reason: 'unavailable' }));
      if (cancelled) return;
      setFridgeStatus(status);
      if (status?.reason?.endsWith('unavailable')) id = setTimeout(check, 10000);
    };
    check();
    return () => { cancelled = true; clearTimeout(id); };
  }, [account, request]);

  const wantedMap = meta && (!code || room) ? settings.map : '';
  useEffect(() => {
    if (!fridgeReady || !wantedMap || warmedRef.current === wantedMap) return undefined;
    const id = setTimeout(() => {
      request('mw2/fridge/warm', 'POST', { map: wantedMap })
        .then(() => { warmedRef.current = wantedMap; })
        .catch(() => {});
    }, MAP_SETTLE_MS);
    return () => clearTimeout(id);
  }, [fridgeReady, wantedMap, request]);

  const preload = useMw2Preload({
    api,
    request,
    map: fridgeReady && !launching && canGetFiles() ? wantedMap : '',
  });

  // Back from the game can restore this page just as it was when it launched.
  useEffect(() => {
    const onShow = (event) => { if (event.persisted) setLaunching(false); };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const me = room?.members.find((m) => m.user_id === account);
  const joinedCode = me && room.code === code ? code : null;
  const readReservedPlayers = useEffectEvent(() => me?.local_players ?? 1);
  useEffect(() => () => { sentPlayersRef.current = null; }, [joinedCode]);

  const myCallsignPayload = useMemo(() => {
    const b = loadout.barracks || DEFAULT_BARRACKS;
    return {
      title_id: loadout.callsign.titleId,
      emblem_id: loadout.callsign.emblemId,
      clan_tag: loadout.callsign.clanTag,
      prestige: b.prestige,
      rank: b.rank,
    };
  }, [
    loadout.callsign.titleId,
    loadout.callsign.emblemId,
    loadout.callsign.clanTag,
    loadout.barracks,
  ]);

  useEffect(() => {
    if (!joinedCode) {
      sentCallsignRef.current = { code: null, sig: '' };
      return undefined;
    }
    const sig = JSON.stringify(myCallsignPayload);
    if (sentCallsignRef.current.code === joinedCode && sentCallsignRef.current.sig === sig) {
      return undefined;
    }
    const timer = setTimeout(() => {
      if (sentCallsignRef.current.code === joinedCode && sentCallsignRef.current.sig === sig) return;
      sentCallsignRef.current = { code: joinedCode, sig };
      request(`mw2/rooms/${encodeURIComponent(joinedCode)}/callsign`, 'PUT', myCallsignPayload)
        .then((next) => {
          if (next?.members) {
            setRoom((prev) => (prev?.code === joinedCode ? { ...prev, members: next.members } : prev));
          }
        })
        .catch(() => {
          if (sentCallsignRef.current.code === joinedCode && sentCallsignRef.current.sig === sig) {
            sentCallsignRef.current = { code: joinedCode, sig: '' };
          }
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [joinedCode, myCallsignPayload, request, setRoom]);

  useEffect(() => {
    if (!joinedCode) return;
    const previous = sentPlayersRef.current;
    if (previous?.count === localPlayers) return;
    const sent = { count: localPlayers, pending: Promise.resolve() };
    sentPlayersRef.current = sent;
    if (!previous && readReservedPlayers() === localPlayers) return;
    sent.pending = (previous?.pending ?? Promise.resolve()).then(async () => {
      if (sentPlayersRef.current !== sent) return;
      try {
        const next = await request(`mw2/rooms/${encodeURIComponent(joinedCode)}/ready`, 'POST', { local_players: localPlayers });
        if (sentPlayersRef.current !== sent) return;
        setRoom((prev) => (prev?.code === joinedCode
          ? { ...prev, members: next.members, total_human_players: next.total_human_players }
          : prev));
      } catch (err) {
        if (sentPlayersRef.current !== sent) return;
        sent.count = readReservedPlayers();
        setLocalPlayers(sent.count);
        setListError(err.message);
      }
    });
  }, [joinedCode, localPlayers, request, setRoom]);

  const warmNow = useCallback(async () => {
    if (!fridgeReady || warming) return;
    setWarming(true);
    try {
      await request('mw2/fridge/warm', 'POST', { map: settings.map });
      warmedRef.current = settings.map;
      setToast(`Preloaded files for ${selectedMap.label}.`);
    } catch (err) {
      setListError(err.message);
    } finally {
      setWarming(false);
    }
  }, [fridgeReady, warming, request, settings.map, selectedMap.label]);

  function change(patch, sfx = 'tick') {
    if (sfx === 'map') playMapCycle();
    else if (sfx === 'equip') playEquip();
    else playTick();
    const next = fitSettings(rules, { ...settings, ...patch });
    saveMatch(MATCH_KEY, next);
    setDraft(next);
    if (!room) return;
    run(async (send) => {
      const updated = await send(roomPath, 'PATCH', patch);
      setRoom((prev) => ({ ...prev, ...updated }));
    });
  }

  function cycleMap(delta) {
    if (!canEdit || busy || enrichedMaps.length === 0) return;
    const currentIdx = enrichedMaps.findIndex((m) => m.id === settings.map);
    const startIdx = currentIdx >= 0 ? currentIdx : 0;
    const nextMap = enrichedMaps[(startIdx + delta + enrichedMaps.length) % enrichedMaps.length];
    if (nextMap) change({ map: nextMap.id }, 'map');
  }

  const roomSettingsPayload = () => ({
    map: settings.map,
    gametype: settings.gametype,
    bots: settings.bots,
    bot_difficulty: settings.bot_difficulty,
  });

  const sessionDisplayName =
    me?.name
    || session?.user?.user_metadata?.full_name
    || session?.user?.user_metadata?.name
    || session?.user?.email?.split('@')[0]
    || 'Task Force';

  const play = () => {
    stopAmbientBed();
    playCountdownTick(false);
    playConfirm();
    return run(async (send, signal) => {
    setLaunching(true);
    const load = beginLoad('mw2');
    try {
      const id = room ? room.code : (await hostRoom(send, 'mw2', roomSettingsPayload())).code;
      const path = `mw2/rooms/${encodeURIComponent(id)}`;
      if (localPlayers > 1 || !room) {
        await send(`${path}/ready`, 'POST', { local_players: localPlayers });
      }
      const current = await send(path);
      if (fridgeReady) {
        send('mw2/fridge/warm', 'POST', { map: current.settings.map }).catch(() => {});
      }
      const totalPlayers = Math.max(current.total_human_players || current.members?.length || 1, localPlayers);
      const baseName = current.members?.find((m) => m.user_id === account)?.name || '';
      const launchName = baseName ? formatTaggedName(baseName, loadout.callsign.clanTag) : '';
      const engineLoadout = serializeMw2EngineLoadout(loadout);
      // Bot Warfare counts only bots, so bots that take the last slots would keep players out.
      const openSlots = Math.max(0, (current.max_players || rules.max_players || 18) - totalPlayers);
      const botCount = Math.max(0, Math.min(MW2_BOT_PERSONA_NAMES.length, openSlots, Math.trunc(Number(current.settings?.bots)) || 0));
      const botNames = botCount > 0 ? MW2_BOT_PERSONA_NAMES.slice(0, botCount).join(',') : '';
      const target = buildMw2LaunchUrl(rules.client_url || DEFAULT_CLIENT_URL, {
        roomCode: current.code,
        wsUrl: current.relay?.url,
        settings: { ...current.settings, bots: botCount },
        isHost: current.is_host,
        players: totalPlayers,
        localPlayers,
        name: launchName,
        loadout: engineLoadout,
        classes: serializeMw2EngineAllClasses(loadout),
        botNames,
        fridge: current.fridge
          ? { ...current.fridge, token: preload.freshToken(PLAY_TOKEN_SECONDS) || current.fridge.token }
          : null,
        apiOrigin: api,
      });
      if (!target) throw new Error('Modern Warfare 2 has no browser address right now.');
      const ops = [send(`${path}/launch`, 'POST').catch(() => {})];
      if (current.is_host) ops.push(send(`${path}/start`, 'POST').catch(() => {}));
      await Promise.all(ops);
      signal.throwIfAborted();
      playCountdownTick(true);
      updateLoadout((prev) => recordLaunchedMatch(prev, current.settings.map));
      load.session();
      load.left();
      rememberGame('mw2-maps');
      navigateTo(withMouse(target, 'mw2'));
    } catch (err) {
      setLaunching(false);
      load.fail(err);
      throw err;
    }
    });
  };

  const invite = () => run(async (send, signal) => {
    const id = room ? room.code : (await hostRoom(send, 'mw2', roomSettingsPayload())).code;
    if (!room && localPlayers > 1) {
      await send(`mw2/rooms/${encodeURIComponent(id)}/ready`, 'POST', { local_players: localPlayers });
    }
    const link = `${window.location.origin}/arcade/mw2/${id}`;
    const copied = await copyText(link);
    if (signal.aborted) return;
    setToast(copied ? 'Invite link copied.' : link);
    if (!room) navigate(`/arcade/mw2/${id}`);
  });

  const kick = (userId, ban) => run(async (send) => {
    const next = await send(`${roomPath}/kick`, 'POST', { user_id: userId, ban });
    setRoom((prev) => ({ ...prev, ...next }));
  });

  const rejoin = () => run(async (send) => {
    await send(`${roomPath}/join`, 'POST');
    retry();
  });

  const leaveRoom = () => leave(room.is_host ? '/close' : '/leave', () => {
    setToast('');
    navigate('/arcade/mw2');
  });

  const desktopCommand = buildDesktopCommand(room, localPlayers);
  const copyDesktopCommand = async () => {
    const copied = await copyText(desktopCommand);
    setDesktopCopied(copied);
    setToast(copied ? 'Launch command copied.' : desktopCommand);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (copied) {
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setDesktopCopied(false);
      }, 2000);
    }
  };

  const noLibrary = fridgeStatus?.reason === 'no_mw2_library';
  const cannotPlay = busy || !meta || noLibrary;
  const maxLobbyPlayers = room ? room.max_players : (rules.max_players || 18);
  const otherRoomPlayers = room
    ? room.members.filter((m) => m.user_id !== account).reduce((sum, m) => sum + (m.local_players || 1), 0)
    : 0;
  const maxLocalPlayers = Math.max(1, Math.min(4, maxLobbyPlayers - otherRoomPlayers));
  const displayPlayers = room ? Math.max(room.total_human_players ?? room.member_count ?? 1, localPlayers) : localPlayers;
  const botCount = Math.max(0, Math.min(settings.bots, MW2_BOT_PERSONA_NAMES.length, maxLobbyPlayers - displayPlayers));
  const lobbyOccupants = displayPlayers + botCount;

  const applyPreset = (preset) => {
    if (busy || !canEdit) return;
    const nextLocal = Math.max(1, Math.min(maxLocalPlayers, preset.localPlayers || 1));
    setLocalPlayers(nextLocal);
    change(preset.patch, 'equip');
    setToast(`Preset loaded: ${preset.label}.`);
  };

  const activePresetId = useMemo(() => {
    const found = CLASSIC_PRESETS.find((p) => (
      p.patch.map === settings.map
      && p.patch.gametype === settings.gametype
      && p.patch.bots === settings.bots
      && p.patch.bot_difficulty === settings.bot_difficulty
      && (p.localPlayers || 1) === localPlayers
    ));
    return found ? found.id : '';
  }, [settings.map, settings.gametype, settings.bots, settings.bot_difficulty, localPlayers]);

  const isTeamMode = settings.gametype !== 'dm';
  const teamSize = isTeamMode && lobbyOccupants % 2 === 0 ? ` · ${lobbyOccupants / 2}v${lobbyOccupants / 2}` : '';
  const matchSummary = settings.bots > 0
    ? `${selectedModeLabel} · ${botCount} ${selectedDifficultyLabel} ${botCount === 1 ? 'bot' : 'bots'} · ${displayPlayers} ${displayPlayers === 1 ? 'player' : 'players'}${teamSize}`
    : `${selectedModeLabel} · No bots · ${displayPlayers > 1 ? `${displayPlayers} players` : 'Friends only'}`;

  const rulesButtonSummary = settings.bots > 0
    ? `${botCount} ${selectedDifficultyLabel} ${botCount === 1 ? 'bot' : 'bots'} · ${localPlayers}P`
    : `No bots · ${localPlayers}P`;

  const activeClass = loadout.classes[loadout.activeClassIndex] || DEFAULT_CLASSES[0];
  const activeCamo = getWeaponCamo(activeClass.camo);
  const activeCallsignTitle = getCallsignTitle(loadout.callsign.titleId);
  const barracks = loadout.barracks || DEFAULT_BARRACKS;
  const prestigeInfo = getPrestigeInfo(barracks.prestige);
  const rankTitle = getRankTitle(barracks.rank);
  const xpInfo = getRankXpProgress(barracks.rank, barracks.xp);
  const equippedStreaks = useMemo(() => sortedKillstreaks(loadout.killstreaks), [loadout.killstreaks]);
  const streaksSummary = equippedStreaks.length > 0
    ? equippedStreaks.map((s) => `${s.kills} ${s.label}`).join(' · ')
    : 'No killstreaks equipped';

  const myClassIntel = `${activeClass.primary} (${activeCamo.label}) · ${activeClass.attachment} · ${activeClass.secondary}`;

  const rosterEntries = useMemo(() => {
    const peerProfiles = [
      { prestige: 3, rank: 61, callsign: { clanTag: '141', titleId: 'task-force', emblemId: 'shield' }, favoriteClass: 'M4A1 · Red Dot Sight · Stopping Power' },
      { prestige: 6, rank: 70, callsign: { clanTag: 'COZY', titleId: 'quickscoper', emblemId: 'crosshair' }, favoriteClass: 'Intervention · FMJ · Sleight of Hand Pro' },
      { prestige: 2, rank: 49, callsign: { clanTag: 'TF14', titleId: 'airborne', emblemId: 'wings' }, favoriteClass: 'UMP45 · Silencer · Marathon Pro' },
    ];
    const humans = room
      ? room.members.map((m, idx) => {
          const isMe = m.user_id === account;
          const peer = peerProfiles[idx % peerProfiles.length];
          const synced = !isMe ? normalizeMemberCallsign(m.callsign, peer) : null;
          const resolvedCallsign = isMe ? loadout.callsign : (synced ? synced.callsign : peer.callsign);
          const resolvedPrestige = isMe ? barracks.prestige : (synced ? synced.prestige : peer.prestige);
          const resolvedRank = isMe ? barracks.rank : (synced ? synced.rank : peer.rank);
          const displayName = isMe
            ? formatTaggedName(m.name, loadout.callsign.clanTag)
            : (synced ? formatTaggedName(m.name, synced.callsign.clanTag) : m.name);
          return {
            key: m.user_id,
            kind: 'human',
            userId: m.user_id,
            isMe,
            hasSyncedCallsign: Boolean(synced),
            isHost: Boolean(m.is_host),
            localPlayers: m.local_players || 1,
            rawName: m.name,
            displayName,
            prestige: resolvedPrestige,
            rank: resolvedRank,
            callsign: resolvedCallsign,
            favoriteClass: isMe ? myClassIntel : peer.favoriteClass,
            stateLabel: m.connected ? 'In Game' : m.ready ? 'Ready' : 'Lobby',
            canModerate: Boolean(room.is_host && !m.is_host),
          };
        })
      : [{
          key: 'local-host',
          kind: 'human',
          userId: account || 'local-host',
          isMe: true,
          hasSyncedCallsign: true,
          isHost: true,
          localPlayers,
          rawName: sessionDisplayName,
          displayName: formatTaggedName(sessionDisplayName, loadout.callsign.clanTag),
          prestige: barracks.prestige,
          rank: barracks.rank,
          callsign: loadout.callsign,
          favoriteClass: myClassIntel,
          stateLabel: 'Ready',
          canModerate: false,
        }];

    const botFactions = Array.from({ length: botCount }, (_, idx) => {
      const slot = isTeamMode ? humans.length + idx : idx;
      return slot % 2 === 0 ? 'tf141' : 'spetsnaz';
    });
    const bots = assignBotPersonas(botFactions).map((persona) => ({
      key: `bot-${persona.id}`,
      kind: 'bot',
      isMe: false,
      isHost: false,
      localPlayers: 1,
      rawName: persona.name,
      displayName: persona.name,
      prestige: persona.prestige,
      rank: persona.rank,
      callsign: persona.callsign,
      favoriteClass: persona.favoriteClass,
      difficultyLabel: selectedDifficultyLabel,
      stateLabel: 'Bot',
      canModerate: false,
    }));

    return [...humans, ...bots].map((entry, idx) => ({
      ...entry,
      faction: isTeamMode ? (idx % 2 === 0 ? 'tf141' : 'spetsnaz') : null,
    }));
  }, [
    room,
    account,
    loadout.callsign,
    barracks.prestige,
    barracks.rank,
    myClassIntel,
    localPlayers,
    sessionDisplayName,
    botCount,
    isTeamMode,
    selectedDifficultyLabel,
  ]);

  const tf141Entries = isTeamMode ? rosterEntries.filter((entry) => entry.faction === 'tf141') : [];
  const spetsnazEntries = isTeamMode ? rosterEntries.filter((entry) => entry.faction === 'spetsnaz') : [];

  const inspectedEntry = useMemo(() => {
    if (selectedRosterKey) {
      const found = rosterEntries.find((e) => e.key === selectedRosterKey);
      if (found) return found;
    }
    return rosterEntries.find((e) => e.isMe) || rosterEntries[0] || null;
  }, [rosterEntries, selectedRosterKey]);

  const renderRosterRow = (entry, faction = null) => {
    const isBot = entry.kind === 'bot';
    const isSelected = inspectedEntry?.key === entry.key;
    const cardTitle = getCallsignTitle(entry.callsign?.titleId);
    const hasCardBg = entry.isMe || entry.hasSyncedCallsign || isBot;
    const cardArt = hasCardBg ? getCallsignCardImage(cardTitle.id) : null;
    const cardClasses = hasCardBg ? `mw2-roster-card mw2-card-theme-${cardTitle.id}` : '';
    const factionClass = faction ? `is-${faction}` : '';
    return (
      <li
        key={entry.key}
        className={`mw2-roster-row ${entry.isMe ? 'is-me' : ''} ${isBot ? 'is-bot' : ''} ${isSelected ? 'is-inspected' : ''} ${factionClass} ${cardClasses}`.trim()}
        data-theme={hasCardBg ? cardTitle.theme : undefined}
      >
        {cardArt && (
          <img
            className="mw2-roster-card-art"
            src={cardArt}
            alt=""
            aria-hidden="true"
            loading="lazy"
          />
        )}
        <div className="mw2-roster-row-inner">
          <button
            type="button"
            className="mw2-roster-select-btn"
            aria-pressed={isSelected}
            onClick={() => {
              playTick();
              setSelectedRosterKey(entry.key);
            }}
          >
            <span className="mw2-roster-rank-chip" aria-hidden="true">
              <Mw2PrestigeBadge prestige={entry.prestige} rank={entry.rank} size="sm" />
              <span className="mw2-roster-lv">{entry.rank}</span>
            </span>
            {hasCardBg && (
              <span className="mw2-roster-emblem" aria-hidden="true">
                <Mw2Emblem
                  id={entry.callsign?.emblemId}
                  avatarBase={avatarBase}
                  className="mw2-roster-emblem-slot"
                />
              </span>
            )}
            <span className="mw2-roster-name">{entry.displayName}</span>
            {(entry.isMe || entry.hasSyncedCallsign) && (
              <span className="mw2-badge mw2-badge-card">
                {entry.isMe ? activeCallsignTitle.label : cardTitle.label}
              </span>
            )}
            {faction === 'tf141' && <span className="mw2-badge mw2-badge-tf141">TF141</span>}
            {faction === 'spetsnaz' && <span className="mw2-badge mw2-badge-spetsnaz">Spetsnaz</span>}
            {entry.isHost && <span className="mw2-badge mw2-badge-host">★ Host</span>}
            {entry.localPlayers > 1 && <span className="mw2-badge mw2-badge-split">{entry.localPlayers}P</span>}
            {isBot && <span className="mw2-badge mw2-badge-bot-tag">BOT</span>}
            {isBot && <span className="mw2-badge mw2-badge-bot">{entry.difficultyLabel}</span>}
          </button>
          <div className="mw2-roster-right">
            <span className="mw2-roster-state">
              {!isBot && <SignalBars active />}
              {entry.stateLabel}
            </span>
            {entry.canModerate && (
              <div className="mw2-roster-mod">
                <button type="button" className="halo-btn mw2-mini-btn" onClick={() => kick(entry.userId, false)} disabled={busy}>
                  Kick
                </button>
                <button type="button" className="halo-btn halo-btn-danger mw2-mini-btn" onClick={() => kick(entry.userId, true)} disabled={busy}>
                  Ban
                </button>
              </div>
            )}
          </div>
        </div>
      </li>
    );
  };

  const { pads, anyConnected: padsConnected, confirmingBack } = useCouchGamepads({
    active: Boolean(session),
    rootRef,
    onStart: () => { if (!cannotPlay && !roomProblem && (!code || room)) play(); },
    confirmBack: Boolean(room),
    onBack: () => { if (room) leaveRoom(); else navigate(code ? '/arcade/mw2' : '/arcade'); },
  });

  const handleSelectClass = (index) => updateLoadout((prev) => ({ ...prev, activeClassIndex: index }));
  const handleUpdateClass = (index, patch) => updateLoadout((prev) => ({
    ...prev,
    classes: prev.classes.map((cls, idx) => (idx === index ? { ...cls, ...patch } : cls)),
  }));
  const handleResetClass = (index) => updateLoadout((prev) => ({
    ...prev,
    classes: prev.classes.map((cls, idx) => (idx === index ? { ...DEFAULT_CLASSES[idx] } : cls)),
  }));
  const handleToggleKillstreak = (streakId) => updateLoadout((prev) => ({
    ...prev,
    killstreaks: toggleKillstreak(prev.killstreaks, streakId),
  }));
  const handleUpdateCallsign = (patch) => updateLoadout((prev) => ({
    ...prev,
    callsign: { ...prev.callsign, ...patch },
  }));
  const handleUpdateBarracks = (patch) => updateLoadout((prev) => ({
    ...prev,
    barracks: { ...(prev.barracks || DEFAULT_BARRACKS), ...patch },
  }));

  const inLobbyShell = Boolean(session && !roomProblem && (!code || room));

  const onShortcut = useEffectEvent((event) => {
    if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target?.closest?.('input, textarea, select, [contenteditable]')) return;
    if (event.key === 'Escape') {
      if (document.querySelector('[role="menu"], [role="dialog"]')) return;
      if (activeTab !== 'lobby') switchTabFromShortcut('lobby');
      return;
    }
    const step = { '[': -1, ']': 1 }[event.key];
    if (!step) return;
    const at = MENU_ITEMS.findIndex((item) => item.id === activeTab);
    switchTabFromShortcut(MENU_ITEMS[(at + step + MENU_ITEMS.length) % MENU_ITEMS.length].id);
  });
  useEffect(() => {
    if (!inLobbyShell) return undefined;
    const onKeyDown = (event) => onShortcut(event);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inLobbyShell]);

  return (
    <main
      className="halo-lobby-page cod-lobby-page mw2-lobby-page"
      ref={rootRef}
      onPointerDown={inLobbyShell ? ensureAmbientOnGesture : undefined}
    >
      <div className="mw2-stage" aria-hidden="true" data-stage-map={selectedMap.id}>
        <div
          className="mw2-stage-map"
          style={{ backgroundImage: `url(${selectedMap.image})` }}
        />
        <div className="mw2-stage-glow" />
      </div>
      <LobbyBar title="Modern Warfare 2" />

      <div className="halo-lobby-wrap mw2-wrap">
        {!inLobbyShell && (
          <header className="mw2-header-signed-out">
            <p className="mw2-eyebrow">Call of Duty</p>
            <h1>Modern Warfare 2</h1>
            <p className="mw2-header-sub">
              All 16 classic maps with Bot Warfare AI, up to 4-player couch split-screen, and instant private rooms.
            </p>
          </header>
        )}

        {(error || listError) && <div className="halo-error" role="alert">{error || listError}{stamp(error)}</div>}
        {confirmingBack && <p className="halo-toast" role="status">Press B again to {room?.is_host ? 'close' : 'leave'} this room.</p>}
        {toast && !roomProblem && <p className="halo-toast" role="status">{toast}</p>}

        {session === undefined ? (
          <section className="halo-card mw2-glass-panel"><p>Opening Modern Warfare 2…</p></section>
        ) : !session ? (
          <SignInGate title="Sign in to play Call of Duty: Modern Warfare 2" />
        ) : roomProblem ? (
          <section className="halo-card mw2-glass-panel">
            <h2>{roomProblem.status === 404 ? 'This room closed' : 'You can’t join this room'}</h2>
            <p>
              {roomProblem.status === 404
                ? 'Rooms close when the host leaves or the server restarts. You can still start your own match.'
                : roomProblem.message}
            </p>
            <div className="halo-lobby-actions">
              <Link to="/arcade/mw2" className="halo-btn halo-btn-primary">Start your own match</Link>
              {roomProblem.code === KICKED && <button type="button" className="halo-btn" onClick={rejoin} disabled={busy}>Join again</button>}
            </div>
          </section>
        ) : code && !room ? (
          <section className="halo-card mw2-glass-panel">
            <p role="status">Joining room <code>{code}</code>…</p>
            <Link className="halo-btn" to="/arcade/mw2">Back to lobby</Link>
          </section>
        ) : (
          <Tabs
            value={activeTab}
            onValueChange={(next) => {
              if (next) {
                playTick();
                setActiveTab(next);
              }
            }}
            orientation="vertical"
            className="mw2-shell"
          >
            <aside className="mw2-rail" aria-label="Modern Warfare 2 navigation">
              <div className="mw2-rail-brand">
                <div className="mw2-rail-top-row">
                  <p className="mw2-eyebrow">Call of Duty</p>
                  <button
                    type="button"
                    className="mw2-sfx-btn"
                    aria-pressed={sfxEnabled}
                    onClick={toggleSfx}
                  >
                    <SfxIcon enabled={sfxEnabled} />
                    <span>{sfxEnabled ? 'SFX On' : 'SFX Muted'}</span>
                  </button>
                </div>
                <h1>Modern Warfare 2</h1>
                {room && (
                  <span className="mw2-room-pill">
                    Room <code>{room.code}</code>
                  </span>
                )}
              </div>

              <button
                type="button"
                className="mw2-start-btn"
                onClick={play}
                disabled={cannotPlay}
              >
                <span className="mw2-xbox-a" aria-hidden="true">A</span>
                <span>{busy ? 'Starting…' : 'Start Match'}</span>
              </button>

              <TabsList aria-label="Modern Warfare 2 menu" className="mw2-menu-list">
                {MENU_ITEMS.map((item) => (
                  <TabsTab key={item.id} value={item.id} className="mw2-menu-item">
                    {item.label}
                  </TabsTab>
                ))}
              </TabsList>

              <RailReadiness
                status={fridgeStatus}
                warming={warming}
                onWarm={warmNow}
                disabled={busy}
                cacheText={cacheLabel(preload.progress, selectedMap.label)}
              />
            </aside>

            <div className="mw2-workspace">
              <TabsPanel value="lobby" className="mw2-panel">
                <section className="mw2-callsign-bar" aria-label="Your callsign and loadout">
                  <Mw2CallsignCard
                    callsign={loadout.callsign}
                    playerName={sessionDisplayName}
                    avatarBase={avatarBase}
                  />

                  <div className="mw2-identity-rank" aria-label="Rank and prestige">
                    <Mw2PrestigeBadge prestige={barracks.prestige} rank={barracks.rank} size="md" />
                    <div className="mw2-identity-rank-meta">
                      <span className="mw2-identity-rank-top">
                        <strong>Lv {barracks.rank}</strong>
                        <span>{barracks.prestige > 0 ? prestigeInfo.label : rankTitle}</span>
                      </span>
                      <div className="mw2-xp-bar mw2-xp-bar-sm" aria-hidden="true">
                        <span className="mw2-xp-fill" style={{ width: `${xpInfo.pct}%` }} />
                      </div>
                      <span className="mw2-identity-xp-label">{xpInfo.label}</span>
                    </div>
                  </div>

                  <div className="mw2-loadout-strip">
                    <div className="mw2-loadout-lines">
                      <p className="mw2-loadout-line">
                        <span className="mw2-loadout-k">Class</span>
                        <strong>{summarizeClass(activeClass, loadout.activeClassIndex)}</strong>
                      </p>
                      <p className="mw2-loadout-line">
                        <span className="mw2-loadout-k">Streaks</span>
                        <strong>{streaksSummary}</strong>
                      </p>
                    </div>
                    <div className="mw2-loadout-links">
                      <button type="button" className="halo-btn mw2-quiet-btn" onClick={() => switchTabFromShortcut('callsign')}>
                        Edit Callsign
                      </button>
                      <button type="button" className="halo-btn mw2-quiet-btn" onClick={() => switchTabFromShortcut('classes')}>
                        Edit Class
                      </button>
                    </div>
                  </div>
                </section>

                <div className="mw2-lobby-grid">
                  <div className="mw2-lobby-col">
                    <section className="mw2-glass-panel mw2-roster-panel" aria-label="Pre-Game Lobby">
                      <div className="mw2-roster-head">
                        <h2>Pre-Game Lobby · {lobbyOccupants} / {maxLobbyPlayers}</h2>
                        <span className="mw2-roster-sub">
                          {room ? (room.is_host ? 'Hosting Room' : 'In Party') : 'Private Match'}
                        </span>
                      </div>

                      {isTeamMode ? (
                        <div className="mw2-faction-roster">
                          <div className="mw2-faction-group mw2-faction-tf141">
                            <div className="mw2-faction-bar">
                              <span className="mw2-faction-name">Task Force 141</span>
                              <span className="mw2-faction-count">{tf141Entries.length}</span>
                            </div>
                            <ul className="mw2-roster-list">
                              {tf141Entries.map((entry) => renderRosterRow(entry, 'tf141'))}
                            </ul>
                          </div>

                          <div className="mw2-faction-group mw2-faction-spetsnaz">
                            <div className="mw2-faction-bar">
                              <span className="mw2-faction-name">Spetsnaz</span>
                              <span className="mw2-faction-count">{spetsnazEntries.length}</span>
                            </div>
                            <ul className="mw2-roster-list">
                              {spetsnazEntries.length > 0 ? (
                                spetsnazEntries.map((entry) => renderRosterRow(entry, 'spetsnaz'))
                              ) : (
                                <li className="mw2-roster-row is-bot is-bot-summary">
                                  <span className="mw2-roster-name">Waiting for opposing squad…</span>
                                </li>
                              )}
                            </ul>
                          </div>

                          {settings.bots === 0 && (
                            <ul className="mw2-roster-list">
                              <li className="mw2-roster-row is-bot is-bot-summary">
                                <span className="mw2-roster-name">No bots — friends only</span>
                              </li>
                            </ul>
                          )}
                        </div>
                      ) : (
                        <div className="mw2-faction-roster">
                          <div className="mw2-ffa-bar">
                            Free-for-All · Every operator for themselves
                          </div>
                          <ul className="mw2-roster-list">
                            {rosterEntries.map((entry) => renderRosterRow(entry, null))}
                            {settings.bots === 0 && (
                              <li className="mw2-roster-row is-bot is-bot-summary">
                                <span className="mw2-roster-name">No bots — friends only</span>
                              </li>
                            )}
                          </ul>
                        </div>
                      )}

                      <div className="mw2-roster-actions">
                        <button
                          type="button"
                          className="halo-btn halo-btn-gold"
                          onClick={invite}
                          disabled={busy || (!room && !meta)}
                        >
                          {room ? 'Copy Invite Link' : 'Invite Friends'}
                        </button>
                        {room && (
                          <button type="button" className="halo-btn halo-btn-danger" onClick={leaveRoom} disabled={busy}>
                            {room.is_host ? 'Close room' : 'Leave room'}
                          </button>
                        )}
                      </div>

                      {padsConnected && (
                        <div className="mw2-pad-list" role="status">
                          {pads.map((pad) => (
                            <span key={pad.slot} className="mw2-pad-badge">P{pad.slot} · {pad.name}</span>
                          ))}
                        </div>
                      )}

                      {!room && (
                        <div className="mw2-open-rooms">
                          <OpenRooms
                            base="/arcade/mw2"
                            disabled={busy}
                            rooms={rooms}
                            describe={(r) => `${r.settings.map_label} · ${r.settings.gametype_label}`}
                            onJoinCode={(id) => navigate(`/arcade/mw2/${encodeURIComponent(id)}`)}
                          />
                        </div>
                      )}
                    </section>

                    {inspectedEntry && (
                      <section className="mw2-glass-panel mw2-roster-inspector" aria-label="Player Intel">
                        <div className="mw2-inspector-head">
                          <span className="mw2-panel-kicker">Operator Intel</span>
                          <span className="mw2-inspector-rank">
                            <Mw2PrestigeBadge prestige={inspectedEntry.prestige} rank={inspectedEntry.rank} size="sm" />
                            <span>
                              {getPrestigeInfo(inspectedEntry.prestige).label} · Lv {inspectedEntry.rank}
                            </span>
                          </span>
                        </div>
                        <div className="mw2-inspector-body">
                          <Mw2CallsignCard
                            callsign={inspectedEntry.callsign}
                            playerName={inspectedEntry.rawName || inspectedEntry.displayName}
                            avatarBase={avatarBase}
                          />
                          <div className="mw2-inspector-details">
                            <p className="mw2-inspector-line">
                              <span>Clan Tag</span>
                              <strong>
                                {inspectedEntry.callsign?.clanTag ? `[${inspectedEntry.callsign.clanTag}]` : 'None'}
                              </strong>
                            </p>
                            <p className="mw2-inspector-line">
                              <span>Equipped Class</span>
                              <strong>{inspectedEntry.favoriteClass}</strong>
                            </p>
                          </div>
                        </div>
                      </section>
                    )}
                  </div>

                  <section className="mw2-glass-panel mw2-map-preview-panel" aria-label="Selected match">
                    <div className="mw2-map-shot">
                      <img src={selectedMap.image} alt={`${selectedMap.label} map preview`} />
                      <div className="mw2-map-shot-pills">
                        <span className="mw2-pill">{selectedMap.size} · {selectedMap.subtitle}</span>
                        {room && !room.is_host && <span className="mw2-pill mw2-pill-host">Host’s Match</span>}
                      </div>
                      {canEdit && (
                        <>
                          <button
                            type="button"
                            className="mw2-map-cycle-btn mw2-map-cycle-prev"
                            aria-label="Previous map"
                            disabled={busy}
                            onClick={() => cycleMap(-1)}
                          >
                            ‹
                          </button>
                          <button
                            type="button"
                            className="mw2-map-cycle-btn mw2-map-cycle-next"
                            aria-label="Next map"
                            disabled={busy}
                            onClick={() => cycleMap(1)}
                          >
                            ›
                          </button>
                        </>
                      )}
                      <div className="mw2-map-shot-scrim">
                        <h2>{selectedMap.label}</h2>
                        <p className="mw2-shot-mode">{selectedModeLabel}</p>
                      </div>
                    </div>

                    <div className="mw2-map-preview-body">
                      <p className="mw2-spotlight-desc">{selectedMap.description}</p>
                      <div className="mw2-callout-strip" aria-label="Tactical map callouts">
                        <span className="mw2-callout-kicker">Callouts</span>
                        <span className="mw2-callout-list">{selectedMap.callouts.join(' · ')}</span>
                      </div>
                      <p className="mw2-spotlight-summary">{matchSummary}</p>
                      {room && !room.is_host && <p className="mw2-guest-note">{guestNote(room)}</p>}

                      <div className="mw2-preview-actions">
                        <button type="button" className="halo-btn" onClick={() => switchTabFromShortcut('map-mode')}>
                          Change Map
                        </button>
                        <button type="button" className="halo-btn" onClick={() => switchTabFromShortcut('rules')}>
                          Match Rules · {rulesButtonSummary}
                        </button>
                        <button
                          type="button"
                          className="mw2-play-inline-btn"
                          onClick={play}
                          disabled={cannotPlay}
                        >
                          {busy ? 'Starting…' : 'Start Match'}
                        </button>
                      </div>

                      <PresetStrip
                        disabled={busy || !canEdit}
                        onApply={applyPreset}
                        activePresetId={activePresetId}
                      />
                    </div>
                  </section>
                </div>
              </TabsPanel>

              <TabsPanel value="map-mode" className="mw2-panel">
                <section className="mw2-glass-panel" aria-label="Game mode">
                  <div className="mw2-panel-head">
                    <div>
                      <p className="mw2-panel-kicker">01 · Playlist</p>
                      <h2>Game Mode</h2>
                    </div>
                    {!canEdit && <span className="mw2-pill mw2-pill-host">Host controls map &amp; mode</span>}
                  </div>
                  <RadioGroup
                    className="mw2-modes"
                    aria-label="Game mode"
                    value={settings.gametype}
                    disabled={busy || !canEdit}
                    onValueChange={(gametype) => change({ gametype })}
                  >
                    {rules.gametypes.map((mode) => (
                      <Radio key={mode.id} value={mode.id} className="mw2-mode-card">
                        <span className="mw2-mode-body">
                          <strong className="mw2-mode-name">{mode.label}</strong>
                          <span className="mw2-mode-desc">
                            {GAMETYPE_DESCRIPTIONS[mode.id] || 'Classic multiplayer match rules.'}
                          </span>
                        </span>
                      </Radio>
                    ))}
                  </RadioGroup>
                </section>

                <section className="mw2-glass-panel" aria-label="Map">
                  <div className="mw2-panel-head">
                    <div>
                      <p className="mw2-panel-kicker">02 · Deployment</p>
                      <h2>Select Map</h2>
                    </div>
                    <div className="mw2-filter-bar" role="group" aria-label="Filter maps">
                      {MAP_FILTERS.map((filter) => (
                        <button
                          key={filter.id}
                          type="button"
                          className="mw2-filter-pill"
                          aria-pressed={mapFilter === filter.id}
                          onClick={() => {
                            playTick();
                            setMapFilter(filter.id);
                          }}
                        >
                          {filter.id === 'all' ? `All (${enrichedMaps.length})` : filter.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <RadioGroup
                    className="mw2-maps"
                    aria-label="Map"
                    value={settings.map}
                    disabled={busy || !canEdit}
                    onValueChange={(map) => change({ map }, 'map')}
                  >
                    {filteredMaps.map((m) => (
                      <Radio
                        key={m.id}
                        value={m.id}
                        className="mw2-map-card"
                      >
                        <img className="mw2-map-thumb" src={m.image} alt="" />
                        <span className="mw2-map-scrim">
                          <span className="mw2-map-top">
                            <strong className="mw2-map-name">{m.label}</strong>
                            <span className="mw2-map-size">{m.size}</span>
                          </span>
                          <span className="mw2-map-sub">{m.subtitle}</span>
                          <span className="mw2-map-callouts">{m.callouts.join(' · ')}</span>
                        </span>
                      </Radio>
                    ))}
                  </RadioGroup>
                </section>
              </TabsPanel>

              <TabsPanel value="rules" className="mw2-panel">
                <section className="mw2-glass-panel" aria-label="Match rules">
                  <div className="mw2-panel-head">
                    <div>
                      <p className="mw2-panel-kicker">Bot Warfare &amp; Split-Screen</p>
                      <h2>Match Rules</h2>
                    </div>
                    {!canEdit && <span className="mw2-pill mw2-pill-host">Host controls bots</span>}
                  </div>

                  <PresetStrip
                    disabled={busy || !canEdit}
                    onApply={applyPreset}
                    activePresetId={activePresetId}
                  />

                  <div className="mw2-controls-grid">
                    <div className="mw2-control-row">
                      <span className="mw2-control-label">AI Bots</span>
                      <SegmentedControl
                        className="mw2-seg mw2-seg-bots"
                        aria-label="AI Bots"
                        value={String(settings.bots)}
                        disabled={busy || !canEdit}
                        onValueChange={(next) => { if (next !== '') change({ bots: Number(next) }); }}
                      >
                        {botOptions.map((count) => (
                          <SegmentedControlItem key={count} value={String(count)}>
                            {count === 0 ? 'None' : String(count)}
                          </SegmentedControlItem>
                        ))}
                      </SegmentedControl>
                      <p className="mw2-control-help">
                        11 bots make a 6v6 and 17 fill all 18 slots. Pick fewer to leave room for friends, or None for friends-only.
                      </p>
                    </div>

                    <div className="mw2-control-row" data-disabled={settings.bots === 0 ? 'true' : undefined}>
                      <span className="mw2-control-label">Bot Skill</span>
                      <SegmentedControl
                        className="mw2-seg"
                        aria-label="Bot Skill"
                        value={settings.bot_difficulty}
                        disabled={busy || !canEdit || settings.bots === 0}
                        onValueChange={(next) => { if (next) change({ bot_difficulty: next }); }}
                      >
                        {rules.bot_difficulties.map((diff) => (
                          <SegmentedControlItem key={diff.id} value={diff.id}>
                            {diff.label}
                          </SegmentedControlItem>
                        ))}
                      </SegmentedControl>
                      {settings.bots === 0 ? (
                        <p className="mw2-control-help">Turn on AI bots above to pick their skill level.</p>
                      ) : difficultySubtitle && (
                        <p className="mw2-control-help">{selectedDifficultyLabel}: {difficultySubtitle}</p>
                      )}
                    </div>

                    <SplitScreenPicker
                      localPlayers={localPlayers}
                      maxLocalPlayers={maxLocalPlayers}
                      busy={busy}
                      padsConnected={padsConnected}
                      pads={pads}
                      onChange={(next) => {
                        playTick();
                        setLocalPlayers(next);
                      }}
                    />
                  </div>
                </section>
              </TabsPanel>

              <TabsPanel value="classes" className="mw2-panel">
                <CreateAClassPanel
                  classes={loadout.classes}
                  activeIndex={loadout.activeClassIndex}
                  onSelectClass={handleSelectClass}
                  onUpdateClass={handleUpdateClass}
                  onResetClass={handleResetClass}
                />
              </TabsPanel>

              <TabsPanel value="killstreaks" className="mw2-panel">
                <KillstreaksPanel
                  selectedIds={loadout.killstreaks}
                  onToggle={handleToggleKillstreak}
                />
              </TabsPanel>

              <TabsPanel value="callsign" className="mw2-panel">
                <CallsignPanel
                  callsign={loadout.callsign}
                  playerName={sessionDisplayName}
                  onChange={handleUpdateCallsign}
                  avatarBase={avatarBase}
                  tetrisAvatars={tetrisAvatars}
                  arcadeProfileAvatar={arcadeProfileAvatar}
                />
              </TabsPanel>

              <TabsPanel value="barracks" className="mw2-panel">
                <BarracksPanel
                  loadout={loadout}
                  playerName={sessionDisplayName}
                  mapLabelById={mapLabelById}
                  onUpdateBarracks={handleUpdateBarracks}
                />
              </TabsPanel>

              <TabsPanel value="controls" className="mw2-panel mw2-single-panel">
                <ControlsPanel title="In-Game Controls" mouse={mouse} keys={KEYS} />
                <ControlsPanel title="Home Screen & Menu Navigation" keys={MENU_KEYS}>
                  <p>
                    These work in the game&rsquo;s own menus. On this page, <kbd>[</kbd> and <kbd>]</kbd> switch
                    sections and <kbd>Esc</kbd> returns to the Lobby.
                  </p>
                </ControlsPanel>
              </TabsPanel>

              <TabsPanel value="desktop" className="mw2-panel mw2-single-panel">
                <section className="halo-card mw2-glass-panel" aria-label="Windows PC App">
                  <h2>Windows PC App (mw2mp.exe)</h2>
                  <p>
                    Want native Windows performance? Launch <code>mw2mp.exe</code> with this command to join the exact
                    same rooms as friends playing in the browser.
                  </p>
                  <pre><code>{desktopCommand}</code></pre>
                  <div className="halo-lobby-actions">
                    <button type="button" className="halo-btn halo-btn-primary" onClick={copyDesktopCommand}>
                      {desktopCopied ? 'Copied' : 'Copy launch command'}
                    </button>
                  </div>
                  <ol className="cod-steps">
                    <li>Extract your Xbox 360 MW2 disc to <strong>game\</strong> and place TU6 <strong>default_mp.xex</strong> inside it.</li>
                    <li>Place TU6 <strong>patch_mp.ff</strong>, <strong>dlc1_ui_mp.ff</strong>, and <strong>dlc2_ui_mp.ff</strong> in <strong>update\</strong>.</li>
                    <li>Optional: place Bot Warfare under <strong>mods\bot_warfare\</strong> for AI bots.</li>
                  </ol>
                </section>
              </TabsPanel>
            </div>
          </Tabs>
        )}
        {session && (
          <p className="cod-foot">
            Everyone plays from their own copy of Modern Warfare 2 in Cozy Fridge or on disk. Cozy Commons does not host
            any Call of Duty files.
          </p>
        )}
      </div>
      {preload.frame}
    </main>
  );
}

export default perArcadeAccount(Mw2Lobby);
