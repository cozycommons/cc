import {playerAssetUrl} from './playerOrigin';

export const LOBBY_PATHS = {'halo-ce': '/arcade/halo', openbf: '/arcade/openbf', bo1: '/arcade/bo1', mw2: '/arcade/mw3', 'mw2-maps': '/arcade/mw2', 'minecraft-beta': '/arcade/minecraft', h1: '/arcade/h1'};

// Continue goes back into the last match. The card on its shelf opens the lobby to choose one.
const RESUME_PATHS = {'halo-ce': '/arcade/halo?play=1', openbf: '/arcade/openbf?play=1'};

export function gameLink(id) {
  return LOBBY_PATHS[id] || '/arcade?game=' + encodeURIComponent(id);
}

export function resolveThumb(game) {
  const raw = game?.thumb_url;
  if (!raw) return null;
  return /^https?:\/\//i.test(raw) ? raw : playerAssetUrl(raw);
}

export function isKids(game) {
  return String(game?.group || '').trim().toLowerCase() === 'kids';
}

export function isClassic(game) {
  return game?.kind === 'flash' || game?.kind === 'wasm' || game?.kind === 'web_bundle' || game?.group === 'Classic Games';
}

export function isXbox(game) {
  return game?.kind === 'web_bundle' && !isKids(game) && !['Classic Games', 'Handheld Games'].includes(game?.group);
}

export const GAME_INFO = {
  'armor-mayhem': {
    genre: 'Action', by: 'Louissi', site: 'Armor Games', year: 2011,
    summary: 'Fight for control of energy crystals in low-gravity arenas.',
    controls: {Move: 'A / D', Jump: 'W', 'Pick up': 'S', 'Aim & fire': 'Mouse', Switch: 'Q', Orders: 'E', Scoreboard: 'R', Adrenaline: 'Space', Pause: 'Esc'},
  },
  'boxhead-2play': {
    genre: 'Survival', by: 'Sean Cooper', site: 'Crazy Monkey Games', year: 2007,
    summary: 'Survive wave after wave of zombies, solo or with a friend.',
    controls: {'Player 1': 'Arrow keys', 'P1 fire': '/', 'P1 switch': ', / .', 'Player 2': 'W A S D', 'P2 fire': 'Space', 'P2 switch': 'Q / E', Pause: 'P'},
  },
  'boxhead-zombie-wars': {
    genre: 'Survival · HD Mod', by: 'Sean Cooper', site: 'Crazy Monkey Games', year: 2008,
    badge: 'HD Mod',
    summary: 'Defend arenas with barricades, MG/mortar/rocket turrets, airstrikes, and bosses. HD and performance modded.',
    controls: {Move: 'W A S D / Arrows', 'Fire / Place': 'Space / R-Click', Weapons: 'Q / E · Scroll · 0–9', Pause: 'P / Esc'},
  },
  'boxhead-more-rooms': {
    genre: 'Survival', by: 'Sean Cooper', site: 'Crazy Monkey Games', year: 2007,
    summary: 'Expanded single-player arenas with Devils, faster waves, and classic upgrades.',
    controls: {Move: 'W A S D / Arrows', Fire: 'Space / R-Click', Weapons: '0–9', Pause: 'P'},
  },
  'boxhead-rooms': {
    genre: 'Survival', by: 'Sean Cooper', site: 'Crazy Monkey Games', year: 2006,
    summary: 'The original Rooms zombie survival arenas that defined Boxhead.',
    controls: {Move: 'W A S D / Arrows', Fire: 'Space / R-Click', Weapons: '0–9', Pause: 'P'},
  },
  'boxhead-halloween': {
    genre: 'Survival', by: 'Sean Cooper', site: 'Crazy Monkey Games', year: 2006,
    summary: 'The original 2006 Halloween Special where Boxhead began.',
    controls: {Move: 'W A S D / Arrows', Fire: 'Space / R-Click', Weapons: '0–9', Pause: 'P'},
  },
  'strike-force-heroes-2': {
    genre: 'Action', by: 'Sky9 Games', site: 'Armor Games', year: 2013,
    summary: 'Build a squad of five soldier classes and take on the campaign.',
    controls: {Move: 'A / D', Jump: 'W / ↑', Crouch: 'S / ↓', 'Aim & fire': 'Mouse', Reload: 'R / Right click', Switch: 'Q / Shift', Killstreak: 'E / Ctrl'},
  },
  'bejeweled-blitz': {
    genre: 'Puzzle', by: 'PopCap Games', site: 'Classic Flash', year: 2009,
    summary: 'Sixty seconds of classic gem-matching cascades, Flame Gems, Star Gems, and Hypercubes.',
    controls: {Swap: 'Click / Tap two adjacent gems'},
  },
  'bejeweled-2': {
    genre: 'Puzzle', by: 'PopCap Games', site: 'Classic Flash', year: 2004,
    summary: 'Classic and Action match-3 gem puzzling from PopCap.',
    controls: {Swap: 'Click / Tap two adjacent gems'},
  },
  'bejeweled-twist': {
    genre: 'Puzzle', by: 'PopCap Games', site: 'Classic Flash', year: 2008,
    summary: 'Rotate 2×2 clusters of gems clockwise to spark chains and Flame Gems.',
    controls: {Rotate: 'Click / Tap a 2×2 cluster'},
  },
  'plants-vs-zombies': {
    genre: 'Tower Defense', by: 'PopCap Games', site: 'Classic Flash', year: 2009,
    summary: 'Collect sunlight, plant Peashooters and Wall-nuts, and keep zombies off the lawn.',
    controls: {'Collect & plant': 'Click / Tap'},
  },
  'halo-ce': {
    genre: 'Xbox · FPS', by: 'Bungie · OpenCE', site: 'WebGL 2', year: 2001,
    summary: 'Multiplayer System Link with friends and the full 10-mission Campaign in your browser with cloud saves.',
    controls: {Move: 'W A S D', 'Aim & fire': 'Mouse / Click', Jump: 'Space', Crouch: 'C / Ctrl', 'Interact / Use': 'E / Tab', Reload: 'R', Grenade: 'G / Right click', Melee: 'F', Pause: 'Esc'},
  },
  openbf: {
    genre: 'Xbox · Shooter', by: 'openbf contributors', site: 'WebGPU', year: 2004,
    renderer: 'WebGPU',
    input: 'Keyboard, gamepad or touch',
    summary: 'The stories of both Battlefront games, plus Instant Action and online Conquest across both eras with up to 8 players, AI bots and cloud saves. Up to 4 people can share one screen.',
    controls: {Move: 'W A S D', 'Aim & fire': 'Mouse / Click', Jump: 'Space', Crouch: 'C', 'Enter vehicle': 'E', Reload: 'R', Grenade: 'G', Zoom: 'Right click', Scoreboard: 'Tab', Pause: 'Esc'},
  },
  bo1: {
    genre: 'Xbox 360 · FPS', by: 'Treyarch', site: 'WebGPU', year: 2010,
    renderer: 'WebGPU',
    summary: 'Hold out in Kino der Toten or fight over Nuketown in your browser, played from your own copy in Cozy Fridge.',
    controls: {Move: 'W A S D', 'Aim & fire': 'Mouse / Click', Aim: 'Right click', Jump: 'Space', Crouch: 'C', 'Reload / Use': 'R', 'Switch weapon': '1', Grenade: 'G', Tactical: 'Q', Knife: 'F', Sprint: 'Shift', Pause: 'Enter / Esc'},
  },
  mw2: {
    genre: 'PC · FPS', by: 'Infinity Ward · iw4L', site: 'WebGPU', year: 2011,
    renderer: 'WebGPU',
    summary: 'Dome, Seatown and Hardhat against bots or friends, streamed from your own game folder or Cozy Fridge.',
    controls: {Move: 'W A S D', 'Aim & fire': 'Mouse / Click', Jump: 'Space', Sprint: 'Shift', Reload: 'R', Release: 'Esc'},
  },
  'pokemon-gen1': {
    genre: 'Handheld · Adventure', by: 'Your own game files', site: 'Gen 1 Recompilation Project', year: 2026,
    input: 'Touch or keyboard',
    summary: 'Explore is for little ones: tap to walk, meet Pokémon and visit five places, with no battles or reading. Whole game is the full adventure. Plays from your own copy in Cozy Fridge.',
    controls: {Explore: 'Tap / Click', 'Whole game': 'On-screen buttons', Move: 'Arrow keys', 'A / B': 'Z / X'},
  },
  handheld: {
    genre: 'Handheld · Your own games', by: 'mGBA and melonDS', site: 'Open source', year: 2026,
    input: 'Touch, keyboard or gamepad',
    summary: 'Play Game Boy, Game Boy Color, Game Boy Advance and Nintendo DS games from your own files. Saves carry on between here and your phone.',
    controls: {Move: 'Arrow keys', 'On a phone': 'On-screen buttons', 'DS touch screen': 'Tap / Click'},
  },
};

export function rendererOf(game) {
  return GAME_INFO[game?.id]?.renderer || 'WebGL 2';
}

export const MODES = {
  sprint: ['40 lines', 'Clear 40 lines as fast as you can.'],
  marathon: ['High score', 'Keep clearing lines as the speed climbs.'],
  battle: ['Versus CPU', 'Send garbage and outlast your rival.'],
  'shell-practice': ['Coaching v2', 'Train finesse, openers and more.'],
  'battle-practice': ['Sparring', 'Pick a bot and play with solid garbage.'],
  practice: ['Live coach', 'Get hints on where to place each piece.'],
};

export function rstrisHubFor(games) {
  const shell = games.some(game => game.shell);
  if (!shell && (games.length < 2 || !games.some(game => MODES[game.id]))) return null;
  const thumb = games.find(game => game.id === 'sprint' && game.thumb_url)?.thumb_url;
  return {id: 'rstris', title: 'Tetris Friends', shell, ...(thumb ? {thumb_url: thumb} : {}),
    description: 'Stack blocks, clear lines and challenge a friend or the computer.'};
}

export const SERIES = [
  {id: 'boxhead', title: 'Boxhead', games: ['boxhead-2play', 'boxhead-zombie-wars', 'boxhead-more-rooms', 'boxhead-rooms', 'boxhead-halloween']},
  {id: 'bejeweled', title: 'Bejeweled', games: ['bejeweled-2', 'bejeweled-blitz', 'bejeweled-twist']},
];

export function seriesOf(id) {
  return SERIES.find(series => series.games.includes(id)) || null;
}

export function gamesIn(series, games) {
  return series.games.map(id => games.find(game => game.id === id)).filter(Boolean);
}

export function groupSeries(games) {
  return games.flatMap(game => {
    const series = seriesOf(game.id);
    const inSeries = series ? gamesIn(series, games) : [];
    if (inSeries.length < 2) return [game];
    return game === games.find(entry => inSeries.includes(entry)) ? [{...inSeries[0], id: series.id, title: series.title, cover: inSeries[0]}] : [];
  });
}

export const FILTERS = [
  {id: 'all', label: 'All'},
  {id: 'play', label: 'Play now'},
  {id: 'friends', label: 'With friends'},
  {id: 'worlds', label: 'Worlds'},
  {id: 'pc', label: 'Needs your PC'},
  {id: 'kids', label: 'Kids'},
];

const FRIENDS_CARDS = {
  bo1: {title: 'Black Ops', tag: 'Zombies · Multiplayer', line: 'Zombies for 4, Multiplayer for 18', words: 'Call of Duty'},
  'mw2-maps': {title: 'Modern Warfare 2', tag: 'Experimental', line: 'Rust, Terminal, Highrise and more', words: 'Call of Duty MW2', bundle: 'mw2'},
  'halo-ce': {title: 'Halo: Combat Evolved', tag: 'Co-op · Versus', line: 'Full campaign and online matches'},
  openbf: {title: 'Battlefront', tag: 'Story · Friends', line: 'Full story and 8-player Conquest', words: 'Star Wars openbf'},
};

// The page lists the mw2 bundle as Modern Warfare 2. Its own title and cover are Modern Warfare 3's.
export const asListed = game => (game.id === 'mw2' ? {...game, id: 'mw2-maps', title: FRIENDS_CARDS['mw2-maps'].title, thumb_url: undefined} : game);
export const MW3_MAPS = new Set(['mp_dome', 'mp_seatown', 'mp_hardhat']);
const MINECRAFT = {id: 'minecraft-beta', title: 'Minecraft Beta', tag: 'Friends server', line: 'Beta 1.7.3 survival. Wakes when you join', action: 'Open'};
const REMASTERED = {id: 'h1', title: 'MW Remastered', tag: 'Cozy Launcher', line: 'Bots and friends from your own Steam copy', action: 'Open', words: 'Call of Duty Modern Warfare MWR'};
const KIDS_ART = ['bath-time', 'peekaboo-meadow', 'snack-time', 'bedtime'];

function inputOf(game) {
  if (game.id === 'rstris' || MODES[game.id]) return 'Touch';
  if (GAME_INFO[game.id]?.input) return GAME_INFO[game.id].input;
  if (game.coop) return '2 player co-op';
  if (game.id.startsWith('boxhead-')) return 'Keyboard or gamepad';
  return Object.values(GAME_INFO[game.id]?.controls || {}).every(keys => /^(Click|Hover)/.test(keys)) ? 'Mouse or touch' : 'Keyboard & mouse';
}

function playCard(game, line) {
  const info = GAME_INFO[game.id];
  return {
    id: game.id, title: game.title, game, to: gameLink(game.id), about: gameLink(game.id), autoplay: true, action: 'Play',
    tag: inputOf(game), line: line || (info ? info.input ? info.genre : `${info.genre} · ${info.year}` : MODES[game.id]?.[0] || game.group || 'Puzzle'),
  };
}

export function seriesCards(series, games) {
  return gamesIn(series, games).map(game => {
    const {year, summary} = GAME_INFO[game.id];
    return playCard(game, `${year} · ${summary}`);
  });
}

// Every game on the home page, grouped by what it takes to start one. A card starts a game only
// when there is nothing left to choose. The rest open a page that asks.
export function homeShelves({games, covers = {}, hub, showAll, services = []}) {
  const art = id => ({id, thumb_url: games.find(game => game.id === id)?.thumb_url || covers[id]});
  const lobbyCard = card => ({...card, game: art(card.id), to: gameLink(card.id), resume: RESUME_PATHS[card.id], action: card.action || 'Choose a match'});
  const hubModes = hub ? games.filter(game => MODES[game.id] && (!hub.shell || game.shell)).length : 0;
  const solo = games.filter(game => !isXbox(game) && !isKids(game) && !(hub && MODES[game.id]));
  const seriesDone = new Set();
  const classics = solo.flatMap(game => {
    const series = seriesOf(game.id);
    const inSeries = series ? gamesIn(series, solo) : [];
    if (inSeries.length < 2) return [playCard(game)];
    if (seriesDone.has(series.id)) return [];
    seriesDone.add(series.id);
    return [{
      ...playCard(inSeries[0], `${GAME_INFO[inSeries[0].id].genre} · ${inSeries.length} games`), id: series.id, title: series.title, to: gameLink(series.id),
      about: undefined, autoplay: false, action: 'Choose a game', series: inSeries.map(entry => playCard(entry)),
      words: inSeries.map(entry => entry.title).join(' '),
    }];
  });
  const xbox = games.filter(isXbox);
  const claimed = new Set(Object.entries(FRIENDS_CARDS).map(([id, card]) => card.bundle || id));
  const known = Object.keys(FRIENDS_CARDS).filter(id => id === 'bo1' || showAll || xbox.some(game => game.id === (FRIENDS_CARDS[id].bundle || id)));
  return [
    {id: 'play', title: 'Play now', note: 'Opens in your browser. No setup.', cards: [
      ...(hub ? [{...playCard(hub, `Puzzle · ${hubModes} ${hubModes === 1 ? 'mode' : 'modes'}`), autoplay: Boolean(hub.shell)}] : []),
      ...classics,
    ]},
    {id: 'friends', title: 'With friends', note: 'Play bots on your own, or send a link and play together.', cards: [
      ...known.map(id => lobbyCard({id, ...FRIENDS_CARDS[id]})),
      ...xbox.filter(game => !claimed.has(game.id)).map(game => ({...playCard(game), autoplay: false})),
    ]},
    {id: 'worlds', title: 'Always-on worlds', note: 'Your place is saved between visits.', cards: [
      ...services.map(service => ({id: service.id, title: service.title, game: service, external: true, action: 'Open',
        tag: service.sso_enabled ? 'Your account' : 'Hosted', line: service.description || service.group})),
      lobbyCard(MINECRAFT),
    ]},
    {id: 'pc', title: 'Needs your PC', note: 'Runs from your own Steam copy with Cozy Launcher.', cards: [lobbyCard(REMASTERED)]},
    {id: 'kids', title: 'Kids', note: 'Big buttons, no reading, and a grown-up lock.', cards: [{
      id: 'kids', title: 'Cozy Kids', tag: 'Touch', line: 'Bath time, snacks and peekaboo', action: 'Open', to: '/arcade/kids',
      game: KIDS_ART.map(art).find(entry => entry.thumb_url) || art(KIDS_ART[0]),
    }]},
  ].filter(shelf => shelf.cards.length > 0);
}

export function findCard(shelves, id) {
  const cards = shelves.flatMap(shelf => shelf.cards);
  return cards.flatMap(card => card.series || []).find(card => card.id === id) || cards.find(card => card.id === id) || null;
}

export function matchesSearch(card, text) {
  const haystack = `${card.title} ${card.tag} ${card.line} ${card.words || ''}`.toLowerCase();
  return text.trim().toLowerCase().split(/\s+/).every(word => haystack.includes(word));
}
