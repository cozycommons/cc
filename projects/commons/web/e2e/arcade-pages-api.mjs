// Made-up replies for every arcade endpoint the pages read. No game files and no real people.
import {buildSyntheticSave} from '../src/arcade/gen3Save.fixture.js';
const flash = (id, title, extra) => ({id, title, kind: 'flash', group: 'Classic Games', frame_rates: [0], aspect: '640/480', coop: false, thumb_url: `/art/${id}.svg`, ...extra});
const bundle = (id, title, extra) => ({id, title, kind: 'web_bundle', frame_rates: [0], ...extra});
const blocks = (id, title, extra) => ({id, title, shell: true, frame_rates: [0, 60], card_url: `/art/${id}.svg`, ...extra});

export const GAMES = [
  blocks('sprint', 'Sprint'), blocks('marathon', 'Marathon'), blocks('battle', 'Battle'), blocks('shell-practice', 'Practice'),
  {id: 'practice', title: 'Practice in Blocks', frame_rates: [0]}, {id: 'battle-practice', title: 'Battle Practice', frame_rates: [0]},
  flash('armor-mayhem', 'Armor Mayhem'), flash('bejeweled-2', 'Bejeweled 2'), flash('bejeweled-blitz', 'Bejeweled Blitz'), flash('bejeweled-twist', 'Bejeweled Twist'),
  flash('boxhead-2play', 'Boxhead 2Play Rooms', {coop: true}), flash('boxhead-halloween', 'Boxhead: Halloween Special'), flash('boxhead-more-rooms', 'Boxhead: More Rooms'),
  flash('boxhead-rooms', 'Boxhead: The Rooms'), flash('boxhead-zombie-wars', 'Boxhead: The Zombie Wars'),
  flash('plants-vs-zombies', 'Plants vs. Zombies'), flash('strike-force-heroes-2', 'Strike Force Heroes 2'),
];
const ACCOUNT_GAMES = [
  bundle('halo-ce', 'Halo: Combat Evolved', {coop: true}), bundle('openbf', 'Star Wars: Battlefront', {coop: true}), bundle('mw2', 'Modern Warfare 3', {coop: true}),
  bundle('handheld', 'Game Boy & DS', {group: 'Handheld Games'}), bundle('pokemon-gen1', 'Creature Quest', {group: 'Handheld Games'}),
  bundle('dino-eggs', 'Dino Eggs', {group: 'Kids', thumb_url: '/art/dino-eggs.svg'}), bundle('pizza-oven', 'Pizza Oven', {group: 'Kids', thumb_url: '/art/pizza-oven.svg'}),
];
const COVERS = Object.fromEntries(['dino-eggs', 'pizza-oven'].map(id => [id, `/art/${id}.svg`]));

const options = entries => Object.entries(entries).map(([id, label]) => ({id, label}));
const day = days => new Date(Date.now() - days * 86_400_000).toISOString();

export const USER = {id: '10000000-0000-4000-8000-000000000001', email: 'ann@example.test', is_anonymous: false, user_metadata: {full_name: 'Ann Example'}};
export function session() {
  const expires = Math.floor(Date.now() / 1000) + 86_400;
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return {access_token: `${part({alg: 'HS256', typ: 'JWT'})}.${part({sub: USER.id, role: 'authenticated', exp: expires})}.made-up`,
    refresh_token: 'made-up', token_type: 'bearer', expires_in: 86_400, expires_at: expires, user: USER};
}

function room(game, code, settings, extra) {
  return {code, game, status: 'waiting', is_host: false, host_user_id: 'u-2', match_seq: 0, max_players: 8, member_count: 1, peer_count: 1, compatible: true, settings,
    members: [{user_id: 'u-2', name: 'Bo', is_host: true, ready: true, connected: true, peer_id: 0}],
    relay: {url: 'wss://relay.example.test/', ticket: 'made-up', expires_at: 1, peer_id: 0}, launch_url: null, server: {online: true, tick_ms_avg: 0.7}, ...extra};
}
const ROOMS = {
  bo1: room('bo1', 'zm-bo1234', {mode: 'zm', mode_label: 'Zombies', map: 'zombie_theater', map_label: 'Kino der Toten', gametype: 'zclassic', gametype_label: 'Classic Zombies'}, {mode: 'zm', mode_label: 'Zombies', max_players: 4}),
  mw2: room('mw2', 'mw2-bo1234', {map: 'mp_rust', map_label: 'Rust', gametype: 'war', gametype_label: 'Team Deathmatch', max_players: 18, bots: 11, bot_difficulty: 'mixed', bot_difficulty_label: 'Mixed'}, {
    max_players: 18,
    total_human_players: 1,
    subnet: '10.36.0.0/24',
    relay: {url: 'wss://relay.example.test/arcade/mw2/relay/mw2-bo1234?ticket=mw2t.made-up', base_url: 'wss://relay.example.test/arcade/mw2/relay/mw2-bo1234', ticket: 'mw2t.made-up', expires_at: 1999999999, subnet: '10.36.0.0/24', max_players: 18},
    fridge: {token: 'mw2f.made-up', expires_at: 1999999999, game_url: '/arcade/mw2/fridge/game/', update_url: '/arcade/mw2/fridge/update/'},
  }),
  mw3: room('mw2', 'mw3-dome-bo1234', {map: 'mp_dome', map_label: 'Dome', mode: 'war', mode_label: 'Team Deathmatch', bots: 6, bot_skill: 'normal', bot_skill_label: 'Normal'}),
  halo: room('halo-ce', 'blood-bo1234', {map: 'bloodgulch', map_label: 'Blood Gulch', gametype: 'slayer', gametype_label: 'Slayer', bots_count: 6, bots_skill: 'normal', bots_teams: 'even'}),
  openbf: room('openbf', 'tat2-bo1234', {map: 'tat2', map_label: 'Tatooine: Mos Eisley', game: 'bf2', era: 'gcw', era_label: 'Galactic Civil War', mode: 'con', mode_label: 'Conquest', bots: 16, difficulty: 'normal', cheats: false, awards: true, build_id: null, protocol: 13}),
};

const H1_ROOM = {
  code: 'h1-ann123', status: 'waiting', match_seq: 0, is_host: true, member_count: 1, all_ready: true, launch: null,
  settings: {map: 'mp_crash', map_label: 'Crash', gametype: 'war', gametype_label: 'Team Deathmatch', bots_count: 10, bot_difficulty: 1, bot_difficulty_label: 'Regular', max_clients: 12, score_limit: 75, time_limit: 10, bots_autofill: true},
  members: [{id: USER.id, name: 'Ann Example', is_host: true, ready: true, online: true}], fridge: {connected: true, files: []},
};

const META = {
  bo1: {game: 'bo1', subnet: '10.36.0.0/24', frame_header_bytes: 12, max_datagram_bytes: 4096, max_rooms: 16,
    modes: [{id: 'zm', label: 'Zombies', max_players: 4, default_map: 'zombie_theater'}, {id: 'mp', label: 'Multiplayer', max_players: 18, default_map: 'mp_nuked'}],
    maps: [{id: 'zombie_theater', label: 'Kino der Toten', mode: 'zm', gametypes: ['zclassic']}, {id: 'zombietron', label: 'Dead Ops Arcade', mode: 'zm', gametypes: ['zdoa']}, {id: 'mp_nuked', label: 'Nuketown', mode: 'mp', gametypes: ['tdm', 'dom']}],
    gametypes: options({zclassic: 'Classic Zombies', zdoa: 'Dead Ops Arcade', tdm: 'Team Deathmatch', dom: 'Domination'}), client_url: '/arcade/bo1/web/', client_urls: {zm: '/arcade/bo1/web/', mp: '/arcade/bo1/web/'}},
  mw2: {
    game: 'mw2', subnet: '10.36.0.0/24', frame_header_bytes: 12, max_datagram_bytes: 4096, max_rooms: 16, max_players: 18, default_map: 'mp_rust',
    maps: options({
      mp_rust: 'Rust', mp_terminal: 'Terminal', mp_highrise: 'Highrise', mp_boneyard: 'Scrapyard',
      mp_favela: 'Favela', mp_afghan: 'Afghan', mp_estate: 'Estate', mp_nightshift: 'Skidrow',
      mp_quarry: 'Quarry', mp_checkpoint: 'Karachi', mp_rundown: 'Rundown', mp_derail: 'Derail',
      mp_subbase: 'Sub Base', mp_underpass: 'Underpass', mp_brecourt: 'Wasteland', mp_invasion: 'Invasion',
    }),
    gametypes: options({war: 'Team Deathmatch', dm: 'Free-for-All', dom: 'Domination', sd: 'Search & Destroy'}),
    max_bots: 17,
    bot_difficulties: options({mixed: 'Mixed', recruit: 'Recruit', regular: 'Regular', hardened: 'Hardened', veteran: 'Veteran'}),
    client_url: '/arcade/mw2/web/',
  },
  mw3: {maps: options({mp_dome: 'Dome', mp_seatown: 'Seatown'}), modes: options({dm: 'Free-for-all', war: 'Team Deathmatch'}), bot_skills: options({easy: 'Easy', normal: 'Normal', hard: 'Hard'}), max_bots: 10, max_players: 8},
  halo: {maps: options({bloodgulch: 'Blood Gulch', hangemhigh: "Hang 'Em High"}), gametypes: options({slayer: 'Slayer', team_slayer: 'Team Slayer'}), bot_skills: ['recruit', 'easy', 'normal', 'heroic', 'veteran', 'legendary'], server: {online: true, tick_ms_avg: 0.7}},
  openbf: {game: 'openbf', protocol: 13, games: options({bf2: 'Battlefront II', bf1: 'Battlefront I'}), eras: options({cw: 'Clone Wars', gcw: 'Galactic Civil War'}), modes: options({con: 'Conquest', ctf: 'Capture the Flag'}),
    maps: [
      ['tat2', 'Tatooine: Mos Eisley', 'bf2', {con: ['gcw', 'cw'], ctf: ['gcw']}], ['bf2_cor1', 'Coruscant: Jedi Temple', 'bf2', {con: ['gcw', 'cw']}],
      ['bf2_hot1', 'Hoth: Echo Base', 'bf2', {con: ['gcw']}], ['bf2_mus1', 'Mustafar: Refinery', 'bf2', {con: ['gcw', 'cw']}], ['bf2_spa1', 'Space Yavin', 'bf2', {ctf: ['gcw']}],
      ['bf1_bes2', 'Bespin: Cloud City', 'bf1', {con: ['gcw', 'cw']}], ['bf1_end1', 'Endor: Bunker', 'bf1', {con: ['gcw']}],
    ].map(([id, label, game, mode_eras]) => ({id, label, game, mode_eras, modes: Object.keys(mode_eras), eras: [...new Set(Object.values(mode_eras).flat())]})),
    difficulties: ['easy', 'normal', 'hard', 'elite'], max_bots: 32, max_players: 8},
  h1: {game: 'h1', runtime: 'h1-mod', maps: options({mp_shipment: 'Shipment', mp_crash: 'Crash'}), gametypes: options({war: 'Team Deathmatch', dm: 'Free-for-All'}),
    bot_difficulties: [{value: 0, label: 'Recruit'}, {value: 1, label: 'Regular'}],
    presets: [{id: 'crash', name: 'Crash 6v6 TDM', description: 'Team Deathmatch on Crash.', map: 'mp_crash', gametype: 'war', bots_count: 10, bot_difficulty: 1, max_clients: 12, score_limit: 75, time_limit: 10}],
    networking: {transport: 'cozy-tunnel', udp_port: 27016, tcp_ports: [], lan_only: true}},
};

const played = (id, game, name, extra) => ({id, game, name, matches: 0, won: 0, lost: 0, drawn: 0, kills: null, deaths: null, seconds: 0, best_score: null, best_kills: null, bests: {}, last_played_at: null, rank: null, ...extra});
const PLAYER = {
  name: 'Soggy Noodle', nickname: 'Soggy Noodle', real_name: 'Ann Example', username: 'ann', is_me: true,
  avatar: '1.gif', character_url: null,
  card: {bio: 'Late-night Kino runs and 40L Sprint.', banner: 'starfall', showcase: 'bo1-zm'},
  career: {arcade_level: 15, total_matches: 17, total_wins: 8, total_kills: 1320, total_deaths: 55, total_seconds: 12600, games_played: 4, games_total: 5},
  games: [
    played('bo1-zm', 'bo1', 'Black Ops Zombies', {
      matches: 3, kills: 1204, deaths: 4, seconds: 3600, best_kills: 611,
      bests: {round: 14, points: 90000, headshots: 320, revives: 5},
      map_bests: [{map: 'zombie_theater', map_label: 'Kino der Toten', mode: 'zclassic', mode_label: 'Classic Zombies', round: 14, kills: 611}],
      last_played_at: day(1), rank: {xp: 600, level: 2, prestige: 0, fraction: 0.1, left: 900},
    }),
    played('bo1', 'bo1', 'Black Ops Multiplayer', {
      matches: 4, won: 3, lost: 1, kills: 84, deaths: 40, seconds: 1800, best_kills: 28,
      combat_record: {
        level: 12, prestige: 0, points: 4500, kills: 84, deaths: 40, wins: 3, losses: 1, ties: 0,
        loadout: {primary: 'AK74u', primary_attachments: 'Grip + Rapid Fire', primary_camo: 'Tiger', secondary: 'Python', perk1: 'Lightweight', perk2: 'Sleight of Hand', perk3: 'Marathon'},
        streaks: [{label: 'Spy Plane', kills: 3}, {label: 'Care Package', kills: 5}, {label: 'Blackbird', kills: 8}],
      },
      last_played_at: day(2), rank: {xp: 12000, level: 12, prestige: 0, fraction: 0.4, left: 800},
    }),
    played('mw2', 'mw2', 'Modern Warfare 3'),
    played('halo-ce', 'halo-ce', 'Halo: Combat Evolved', {
      matches: 2, won: 1, lost: 1, kills: 32, deaths: 11, seconds: 1200, best_score: 25,
      map_bests: [{map: 'a10', map_label: 'The Pillar of Autumn', mode: 'campaign', mode_label: 'Campaign', score: 25}],
      last_played_at: day(2), rank: {xp: 250, level: 1, prestige: 0, fraction: 0.5, left: 250},
    }),
    played('openbf', 'openbf', 'Star Wars: Battlefront'),
  ],
  recent: [
    {id: 'm-1', game: 'bo1', mode: 'zclassic', map: 'zombie_theater', started_at: day(0.2), ended_at: day(0.2), result: null, score: 90000, kills: 611, deaths: 1, extras: {round: 14, headshots: 184, revives: 2}, title: 'bo1-zm', name: 'Black Ops Zombies', map_label: 'Kino der Toten', mode_label: 'Zombies'},
    {id: 'm-2', game: 'bo1', mode: 'tdm', map: 'mp_nuked', started_at: day(0.8), ended_at: day(0.8), result: 'won', score: 2800, kills: 28, deaths: 10, extras: {streak: 8}, title: 'bo1', name: 'Black Ops Multiplayer', map_label: 'Nuketown', mode_label: 'Team Deathmatch'},
    {id: 'm-3', game: 'bo1', mode: 'zclassic', map: 'zombie_theater', started_at: day(1.5), ended_at: day(1.5), result: null, score: 42100, kills: 342, deaths: 2, extras: {round: 11, headshots: 96}, title: 'bo1-zm', name: 'Black Ops Zombies', map_label: 'Kino der Toten', mode_label: 'Zombies'},
    {id: 'm-4', game: 'halo-ce', mode: 'slayer', map: 'bloodgulch', started_at: day(2.1), ended_at: day(2.1), result: 'won', score: 25, kills: 25, deaths: 8, extras: {}, title: 'halo-ce', name: 'Halo: Combat Evolved', map_label: 'Blood Gulch', mode_label: 'Slayer'},
    {id: 'm-5', game: 'bo1', mode: 'dom', map: 'mp_nuked', started_at: day(3.2), ended_at: day(3.2), result: 'lost', score: 1950, kills: 19, deaths: 16, extras: {}, title: 'bo1', name: 'Black Ops Multiplayer', map_label: 'Nuketown', mode_label: 'Domination'},
    {id: 'm-6', game: 'halo-ce', mode: 'campaign', map: 'a10', started_at: day(4.0), ended_at: day(4.0), result: 'won', score: 18, kills: 7, deaths: 3, extras: {}, title: 'halo-ce', name: 'Halo: Combat Evolved', map_label: 'The Pillar of Autumn', mode_label: 'Campaign'},
  ],
  tetris: {
    standings: {sprint: {best_time_ms: 61234, runs_recorded: 8}},
    ranks: {sprint: 1, marathon: null, battle: null},
    rivals: [{name: 'Bo', real_name: 'Bo Example', username: 'bo', avatar: '2.gif', character_url: null, wins: 4, losses: 2, draws: 0, last_played_at: day(2)}],
    totals: {runs: 8, lines: 320, four_line_clears: 22, max_combo: 5},
    runs: [
      {id: 'r-1', game: 'sprint', started_at: Math.floor(Date.parse(day(0.5)) / 1000), complete: true, metrics: {elapsed_ms: 61234, lines: 40}},
      {id: 'r-2', game: 'battle', started_at: Math.floor(Date.parse(day(1.9)) / 1000), complete: true, metrics: {won: true, opponent: 'Bo', kos: 3, rank: 8}},
    ],
  },
  handhelds: {
    total_play_ms: 7_500_000,
    games: [
      {id: 7, name: 'Homebrew Quest', platform: 'Game Boy Advance', platform_slug: 'gba', play_ms: 7_500_000, last_played_at: day(2), saved_at: day(2), save_source: 'device', trainer: 'Ann', save_play_seconds: 10800, save_count: 3, uploaded: true, playable: true},
      {id: 9, name: 'Touch Puzzles', platform: 'Nintendo DS', platform_slug: 'nds', play_ms: 0, last_played_at: null, saved_at: day(1), save_source: 'play', trainer: null, save_play_seconds: null, save_count: null, uploaded: false, playable: false},
    ],
  },
  worlds: {minecraft: {linked: true, username: 'AnnCraft', verified: true, linked_at: 1734000000}, has_character_service: true},
  medals: [
    {id: 'zombie-survivor', label: 'Round 10 Survivor', detail: 'Round 14 on Black Ops Zombies', game: 'bo1-zm', tier: 'silver'},
    {id: 'multi-game-regular', label: 'Arcade Regular', detail: '4 games played', game: 'arcade', tier: 'gold'},
    {id: 'handheld-trainer', label: 'Pocket Trainer', detail: 'Trainer Ann on Homebrew Quest', game: 'handhelds', tier: 'bronze'},
  ],
  medal_progress: [
    {id: 'multi-game-regular', label: 'Arcade Regular', game: 'arcade', earned: true, tier: 'gold', next_tier: null, current: 4, target: 4, unit: 'games', progress: 1, detail: '4 games played', criteria: 'Play 3 different arcade games'},
    {id: 'zombie-survivor', label: 'Round 10 Survivor', game: 'bo1-zm', earned: true, tier: 'silver', next_tier: 'gold', current: 14, target: 20, unit: 'round', progress: 0.7, detail: 'Round 14 of 20', criteria: 'Survive to Round 10 in Zombies'},
    {id: 'handheld-trainer', label: 'Pocket Trainer', game: 'handhelds', earned: true, tier: 'bronze', next_tier: null, current: 1, target: 1, unit: 'save', progress: 1, detail: 'Trainer Ann on Homebrew Quest', criteria: 'Sync a handheld trainer save'},
    {id: 'sub-60-sprinter', label: 'Sub-60 Sprinter', game: 'rstris', earned: false, tier: null, next_tier: 'gold', current: 61234, target: 60000, unit: 'ms', progress: 0.98, detail: '1:01.23 vs 1:00.00', criteria: 'Finish 40-line Sprint under 1:00.00'},
    {id: 'prestige-operator', label: 'Prestige Operator', game: 'bo1', earned: false, tier: null, next_tier: 'gold', current: 12, target: 50, unit: 'level', progress: 0.24, detail: 'Level 12 of 50', criteria: 'Reach Prestige 1 in Black Ops MP'},
    {id: 'battlefront-commander', label: 'Galactic Commander', game: 'openbf', earned: false, tier: null, next_tier: 'silver', current: 0, target: 3, unit: 'matches', progress: 0, detail: '0 of 3 battles', criteria: 'Win a battle or play 3 matches in Battlefront'},
  ],
  activity: {
    window_days: 30, total_sessions: 17, active_days: 9, current_streak_days: 3, longest_streak_days: 4,
    days: Array.from({length: 30}, (_, idx) => {
      const date = new Date(Date.now() - (29 - idx) * 86_400_000).toISOString().slice(0, 10);
      const pattern = [0, 0, 1, 0, 2, 0, 0, 1, 3, 0, 0, 2, 1, 0, 0, 0, 1, 0, 2, 4, 1, 0, 0, 1, 0, 2, 1, 2, 3, 2];
      const count = pattern[idx] || 0;
      return count > 0 ? {date, count, top_game: idx % 2 === 0 ? 'bo1-zm' : 'rstris'} : {date, count: 0};
    }),
  },
  vs_me: null,
};
const {rivals: _peerRivals, ...peerTetris} = PLAYER.tetris;
const PEER_PLAYER = {
  ...PLAYER,
  name: 'Bo', nickname: 'Bo', real_name: 'Bo Example', username: 'bo', is_me: false,
  card: {bio: 'Battlefront and Tetris Battle.', banner: 'covenant-cyan', showcase: 'openbf'},
  career: {...PLAYER.career, games_played: 5, games_total: 5},
  tetris: peerTetris,
  games: [
    ...PLAYER.games.slice(0, 4),
    played('openbf', 'openbf', 'Star Wars: Battlefront', {
      matches: 4, won: 3, lost: 1, kills: 64, deaths: 18, seconds: 1600, best_score: 48,
      bests: {captures: 6},
      campaign: {completed: ['bf2_geo1', 'bf2_myg1', 'bf2_spa2'], played: ['bf2_geo1', 'bf2_myg1', 'bf2_spa2', 'bf2_fel1'], completed_count: 3, total: 18, next_id: 'bf2_fel1'},
      map_bests: [{map: 'tat2', map_label: 'Tatooine: Mos Eisley', mode: 'con', mode_label: 'Conquest', score: 48}],
      last_played_at: day(1), rank: {xp: 800, level: 3, prestige: 0, fraction: 0.3, left: 700},
    }),
  ],
  handhelds: undefined,
  activity: undefined,
  worlds: {minecraft: {linked: true, username: 'BoCraft', verified: true}, has_character_service: true},
  medals: PLAYER.medals.filter(m => m.id !== 'handheld-trainer'),
  medal_progress: PLAYER.medal_progress.filter(m => m.id !== 'handheld-trainer'),
  unavailable: [],
  vs_me: {
    tetris_h2h: {wins: 4, losses: 2, draws: 0, last_played_at: day(2)},
    summary: {shared_games: 4, my_leads: 3, their_leads: 1, ties: 0},
    career: {my_level: 15, their_level: 12, my_matches: 17, their_matches: 11, my_games_played: 4, their_games_played: 5},
    metrics: [
      {game: 'bo1-zm', id: 'bo1-zm:round', label: 'Zombies Best Round', my_value: 14, their_value: 11, my_display: 'Round 14', their_display: 'Round 11', unit: 'round', lower_is_better: false, leader: 'me'},
      {game: 'bo1', id: 'bo1:kd', label: 'BO1 MP K/D', my_value: 2.1, their_value: 1.65, my_display: '2.10', their_display: '1.65', unit: 'ratio', lower_is_better: false, leader: 'me'},
      {game: 'rstris', id: 'rstris:sprint', label: 'Tetris Sprint 40L', my_value: 61234, their_value: 58410, my_display: '1:01.23', their_display: '0:58.41', unit: 'ms', lower_is_better: true, leader: 'them'},
      {game: 'halo-ce', id: 'halo-ce:wr', label: 'Halo Win Rate', my_value: 50, their_value: 40, my_display: '50%', their_display: '40%', unit: 'percent', lower_is_better: false, leader: 'me'},
    ],
  },
};
const PLAYERS_ROSTER = {
  players: [
    {name: 'Soggy Noodle', real_name: 'Ann Example', username: 'ann', avatar: '1.gif', character_url: null, is_me: true, banner: 'starfall', games_played: 4, total_matches: 17, highlight: 'Round 14 · Zombies', last_active_at: day(1)},
    {name: 'Bo', real_name: 'Bo Example', username: 'bo', avatar: '2.gif', character_url: null, is_me: false, banner: 'covenant-cyan', games_played: 2, total_matches: 9, highlight: 'Level 1 · Halo', last_active_at: day(2)},
  ],
};
const OPENBF_STORY = ['bf2_geo1', 'bf2_myg1'].map(map => ({id: `m-${map}`, game: 'openbf', mode: 'campaign', map, started_at: day(1), ended_at: day(1), result: 'won', score: 40, kills: 12, deaths: 3, extras: {}, title: 'openbf', name: 'Star Wars: Battlefront', map_label: map, mode_label: 'Campaign'}));
const save = (id, extra) => ({id, bytes: 131072, save_count: id, info: {trainer: 'Ann', play_seconds: 3600 * id}, source: 'device', held: false, current: false, created_at: day(4 - id), ...extra});
const mon = (box, slot, speciesId, nickname, level, extra) => ({box, slot, speciesId, nickname, level, otId: 0x00c80064, ...extra});
export const SAVE_FILE = buildSyntheticSave({layout: 'cfru', slot0: {
  counter: 2, trainer: {name: 'Ann', gender: 0, trainerId: 100, secretId: 200, hours: 2, minutes: 0, seconds: 0},
  party: [{speciesId: 6, nickname: 'Blaze', level: 58, heldItemId: 200}, {speciesId: 25, nickname: 'PIKACHU', level: 31}],
  boxes: [mon(1, 1, 777, 'Petal', 22), mon(1, 2, 1, 'Sprout', 9), mon(1, 9, 131, 'Nessie', 35), mon(3, 10, 94, 'Spooky', 54, {heldItemId: 196})],
}});
const DEVICE = {id: '20000000-0000-4000-8000-000000000001', label: 'Phone', created_at: day(3), last_used_at: day(1)};
const VAULT = {fridge: true, devices: [DEVICE], games: [
  {id: 7, name: 'Homebrew Quest', platform: 'Game Boy Advance', available: true, uploaded: true, saved_at: day(2), play_ms: 7_500_000, held: 1},
  {id: 8, name: 'Pocket Garden', platform: 'Game Boy Color', available: true, uploaded: false, saved_at: null, play_ms: 0, held: 0},
  {id: 9, name: 'Touch Puzzles', platform: 'Nintendo DS', available: true, uploaded: false, saved_at: day(1), play_ms: 0, held: 0},
]};
const KEYS = {left: 'ArrowLeft', right: 'ArrowRight', soft: 'ArrowDown', hard: 'Space', cw: 'KeyX', ccw: 'KeyZ', hold: 'KeyC', pause: 'Escape'};

const REPLIES = {
  'GET guest/catalog': {installed: true, games: GAMES, covers: COVERS},
  'GET package': {installed: true, can_install: false, games: [...GAMES, ...ACCOUNT_GAMES], covers: COVERS, recipes: [], coop_rooms: []},
  'GET profile': {nickname: 'Ann', avatar: '', frame_rate: 0, das_ms: 133, arr_ms: 10, music: 50, effects: 50, controls: {}},
  'GET external': {services: [{id: 'world-one', title: 'World One', group: 'Hosted', description: 'A made-up world', sso_enabled: true}]},
  'POST external/world-one/launch': {url: 'about:blank'},
  'GET handling': {das_ms: 133, arr_ms: 10}, 'GET runs': [], 'GET rooms/held': {room: null}, 'POST rooms/ticket': {mode: 'local'}, 'GET head-to-head': {rivals: []},
  'GET player': PLAYER, 'GET players': PLAYERS_ROSTER,
  'GET bo1/fridge/status': {connected: true, ready: true, libraries: []}, 'POST bo1/fridge/warm': {ready: true},
  'POST bo1/fridge/token': {token: 'bo1f.made-up', expires_at: Math.floor(Date.now() / 1000) + 3600},
  'GET mw2/fridge/status': {ready: true, library_id: 'lib-mw2', library_label: 'mw2-360', libraries: [{id: 'lib-mw2', label: 'mw2-360'}]},
  'POST mw2/fridge/warm': {library_label: 'mw2-360', map: 'mp_rust', queued_members: 0, states: {}},
  'POST mw2/fridge/token': {token: 'mw2f.made-up', expires_at: Math.floor(Date.now() / 1000) + 3600},
  'POST mw3/warm': {ready: true},
  'GET minecraft/status': {server: {configured: true, running: false, ready: false, state: 'asleep', players_online: 0, address: 'mc.example.test:25565', version: 'Beta 1.7.3'}, me: {linked: false, username: null, verified: false}, allowlist: []},
  'POST minecraft/wake': {ok: true, server: {configured: true, running: true, ready: false, state: 'starting', players_online: 0, address: 'mc.example.test:25565', version: 'Beta 1.7.3'}}, 'GET minecraft/sprout/deck': {cards: [], due: 0}, 'GET minecraft/companion/stream': {}, 'POST minecraft/companion/test-event': {ok: true},
  'GET vault': VAULT, 'POST vault/devices': {...DEVICE, token: 'cozysave_made-up'},
  'GET vault/games/7/saves': {saves: [save(3, {held: true}), save(2, {current: true}), save(1)], more: false}, 'GET vault/games/8/saves': {saves: [], more: false},
  'GET vault/games/9/saves': {saves: [save(1, {source: 'play', current: true, save_count: null, info: {}, bytes: 524288})], more: false},
  'POST h1/rooms': H1_ROOM, 'GET h1/presets': {presets: META.h1.presets},
  'GET openbf/daily': {title: 'Classic armies', text: 'The Empire against the Rebels.', map_label: 'Tatooine: Mos Eisley', mode_label: 'Conquest', minutes: 10, ends_at: day(-1), players: 9,
    play: {map: 'tat2', mode: 'con', era: 'gcw', difficulty: 'normal', time_limit: 10, team_size: 100, reinforcements: 100, daily: 20260101},
    scores: [{place: 1, me: false, name: 'Bo Example', score: 212, kills: 1}, {place: 7, me: true, name: 'Ann', score: 64, kills: 18}]},
  'POST telemetry/load': {ok: true},
};

export function reply(method, path, query, body, origin) {
  const known = REPLIES[`${method} ${path}`];
  if (known) return known;
  const [game, area, code] = path.split('/');
  if (method === 'GET' && area === 'meta' && META[game]) return META[game];
  if (ROOMS[game] && area === 'rooms') return method === 'GET' && !code ? {rooms: [ROOMS[game]]} : ROOMS[game];
  if (path === 'matches') return {recent: [], best_by_map: query.get('game') === 'openbf' ? OPENBF_STORY : []};
  if (path === 'controls') return {game: query.get('game'), actions: Object.keys(KEYS).map(id => ({id, label: id})), binding: {keys: KEYS, pad: {}}};
  if (path === 'leaderboards') return {scope: query.get('scope'), size: 1, boards: {}};
  if (path === 'profile/name') return {nickname: body.nickname, name: body.nickname || 'Ann Example'};
  if (path === 'profile/card') return {card: {...PLAYER.card, ...body}, avatar: body.avatar || PLAYER.avatar};
  if (path.startsWith('players/')) return path.slice(8).toLowerCase() === 'ann' ? PLAYER : PEER_PLAYER;
  if (path === 'profile' || path === 'profile/kids') return {...REPLIES['GET profile'], ...body};
  if (/^web-profiles\/[\w-]+$/.test(path)) return {rev: 1, files: {}};
  if (/^web-profiles\/[\w-]+\/backups$/.test(path)) return {backups: []};
  if (/^web-profiles\/[\w-]+\/backups\/\d{1,2}\/restore$/.test(path)) return {rev: 2, files: {}};
  if (/^web-profiles\/[\w-]+\/token$/.test(path)) return {token: 'wp.made-up'};
  if (path === 'sessions' || path === 'guest/sessions') {
    const wanted = [...GAMES, ...ACCOUNT_GAMES].find(entry => entry.id === body.game);
    if (wanted?.kind === 'web_bundle') return {kind: 'web_bundle', game: wanted.id, launch_url: origin + '/arcade/w/made-up/', profile_token: 'wp.made-up'};
    return wanted?.shell || body.game === 'rstris' ? {id: 's-1', game: 'blocks-shell', title: 'Blocks and Friends', shell_mode: wanted?.id || '', input: {targets: {}}}
      : {id: 's-1', game: wanted?.id, kind: wanted?.kind, title: wanted?.title, coop: wanted?.coop, aspect: wanted?.aspect, input: {targets: {}}};
  }
  if (method === 'POST' && path === 'openbf/preload') return {preload_url: origin + '/arcade/openbf/web/preload#ticket=made-up', expires_at: Math.floor(Date.now() / 1000) + 1800};
  if (game === 'h1' && area === 'rooms' && code) return H1_ROOM;
  if (/^vault\/games\/\d+\/saves\/\d+\/file$/.test(path)) return SAVE_FILE;
  if (game === 'vault') return {ok: true};
  if (path === 'coop/rooms') return method === 'GET' ? {rooms: []} : {room: 'made-up-room', game_id: body.game_id};
  if (method === 'DELETE' && path === 'coop/rooms/made-up-room') return {ok: true};
  if (path === 'coop/signal') return method === 'POST' ? {ok: true, seq: 1} : {messages: [], next: 0, ice_servers: [{urls: ['stun:stun.cloudflare.com:3478']}]};
  return null;
}
