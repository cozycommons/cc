/**
 * Shared VALORANT map & agent visual metadata (public valorant-api.com URLs + minimap transforms).
 * Kept lightweight so both the Cozy Coach dashboard cards and the 3D engine can import it.
 */

export const VALORANT_MAPS = {
  abyss: {
    id: 'abyss',
    name: 'Abyss',
    minimap: 'https://media.valorant-api.com/maps/224b0a95-48b9-f703-1bd8-67aca101a61f/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/224b0a95-48b9-f703-1bd8-67aca101a61f/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/224b0a95-48b9-f703-1bd8-67aca101a61f/splash.png',
    xm: 0.000081, ym: -0.000081, xa: 0.5, ya: 0.5,
  },
  ascent: {
    id: 'ascent',
    name: 'Ascent',
    minimap: 'https://media.valorant-api.com/maps/7eaecc1b-4337-bbf6-6ab9-04b8f06b3319/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/7eaecc1b-4337-bbf6-6ab9-04b8f06b3319/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/7eaecc1b-4337-bbf6-6ab9-04b8f06b3319/splash.png',
    xm: 0.00007, ym: -0.00007, xa: 0.813895, ya: 0.573242,
  },
  bind: {
    id: 'bind',
    name: 'Bind',
    minimap: 'https://media.valorant-api.com/maps/2c9d57ec-4431-9c5e-2939-8f9ef6dd5cba/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/2c9d57ec-4431-9c5e-2939-8f9ef6dd5cba/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/2c9d57ec-4431-9c5e-2939-8f9ef6dd5cba/splash.png',
    xm: 0.000059, ym: -0.000059, xa: 0.576941, ya: 0.967566,
  },
  breeze: {
    id: 'breeze',
    name: 'Breeze',
    minimap: 'https://media.valorant-api.com/maps/2fb9a4fd-47b8-4e7d-a969-74b4046ebd53/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/2fb9a4fd-47b8-4e7d-a969-74b4046ebd53/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/2fb9a4fd-47b8-4e7d-a969-74b4046ebd53/splash.png',
    xm: 0.00007, ym: -0.00007, xa: 0.465123, ya: 0.833078,
  },
  corrode: {
    id: 'corrode',
    name: 'Corrode',
    minimap: 'https://media.valorant-api.com/maps/1c18ab1f-420d-0d8b-71d0-77ad3c439115/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/1c18ab1f-420d-0d8b-71d0-77ad3c439115/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/1c18ab1f-420d-0d8b-71d0-77ad3c439115/splash.png',
    xm: 0.00007, ym: -0.00007, xa: 0.526158, ya: 0.5,
  },
  fracture: {
    id: 'fracture',
    name: 'Fracture',
    minimap: 'https://media.valorant-api.com/maps/b529448b-4d60-346e-e89e-00a4c527a405/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/b529448b-4d60-346e-e89e-00a4c527a405/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/b529448b-4d60-346e-e89e-00a4c527a405/splash.png',
    xm: 0.000078, ym: -0.000078, xa: 0.556952, ya: 1.155886,
  },
  haven: {
    id: 'haven',
    name: 'Haven',
    minimap: 'https://media.valorant-api.com/maps/2bee0dc9-4ffe-519b-1cbd-7fbe763a6047/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/2bee0dc9-4ffe-519b-1cbd-7fbe763a6047/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/2bee0dc9-4ffe-519b-1cbd-7fbe763a6047/splash.png',
    xm: 0.000075, ym: -0.000075, xa: 1.09345, ya: 0.642728,
  },
  icebox: {
    id: 'icebox',
    name: 'Icebox',
    minimap: 'https://media.valorant-api.com/maps/e2ad5c54-4114-a870-9641-8ea21279579a/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/e2ad5c54-4114-a870-9641-8ea21279579a/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/e2ad5c54-4114-a870-9641-8ea21279579a/splash.png',
    xm: 0.000072, ym: -0.000072, xa: 0.460214, ya: 0.304687,
  },
  lotus: {
    id: 'lotus',
    name: 'Lotus',
    minimap: 'https://media.valorant-api.com/maps/2fe4ed3a-450a-948b-6d6b-e89a78e680a9/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/2fe4ed3a-450a-948b-6d6b-e89a78e680a9/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/2fe4ed3a-450a-948b-6d6b-e89a78e680a9/splash.png',
    xm: 0.000072, ym: -0.000072, xa: 0.454789, ya: 0.917752,
  },
  pearl: {
    id: 'pearl',
    name: 'Pearl',
    minimap: 'https://media.valorant-api.com/maps/fd267378-4d1d-484f-ff52-77821ed10dc2/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/fd267378-4d1d-484f-ff52-77821ed10dc2/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/fd267378-4d1d-484f-ff52-77821ed10dc2/splash.png',
    xm: 0.000078, ym: -0.000078, xa: 0.480469, ya: 0.916016,
  },
  split: {
    id: 'split',
    name: 'Split',
    minimap: 'https://media.valorant-api.com/maps/d960549e-485c-e861-8d71-aa9d1aed12a2/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/d960549e-485c-e861-8d71-aa9d1aed12a2/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/d960549e-485c-e861-8d71-aa9d1aed12a2/splash.png',
    xm: 0.000078, ym: -0.000078, xa: 0.842188, ya: 0.697578,
  },
  summit: {
    id: 'summit',
    name: 'Summit',
    minimap: 'https://media.valorant-api.com/maps/756da597-416b-c0f2-f47b-afbdf28670bc/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/756da597-416b-c0f2-f47b-afbdf28670bc/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/756da597-416b-c0f2-f47b-afbdf28670bc/splash.png',
    xm: 0.000075, ym: -0.000075, xa: 0.047401, ya: 0.978891,
  },
  sunset: {
    id: 'sunset',
    name: 'Sunset',
    minimap: 'https://media.valorant-api.com/maps/92584fbe-486a-b1b2-9faa-39b0f486b498/displayicon.png',
    banner: 'https://media.valorant-api.com/maps/92584fbe-486a-b1b2-9faa-39b0f486b498/listviewicon.png',
    splash: 'https://media.valorant-api.com/maps/92584fbe-486a-b1b2-9faa-39b0f486b498/splash.png',
    xm: 0.000078, ym: -0.000078, xa: 0.5, ya: 0.515625,
  },
};

export const VALORANT_AGENT_IDS = {
  'kay/o': '601dbbe7-43ce-be57-2a40-4abd24953621',
  kayo: '601dbbe7-43ce-be57-2a40-4abd24953621',
  skye: '6f2a04ca-43e0-be17-7f36-b3908627744d',
  phoenix: 'eb93336a-449b-9c1b-0a54-a891f7921d69',
  jett: 'add6443a-41bd-e414-f6ad-e58d267f4e95',
  raze: 'f94c3b30-42be-e959-889c-5aa313dba261',
  omen: '8e253930-4c05-31dd-1b6c-968525494517',
  sage: '569fdd95-4d10-43ab-ca70-79becc718b46',
  sova: '320b2a48-4d9b-a075-30f1-1f93a9b638fa',
  viper: '707eab51-4836-f488-046a-cda6bf494859',
  killjoy: '1e58de9c-4950-5125-93e9-a0aee9f98746',
  cypher: '117ed9e3-49f3-6512-3ccf-0cada7e3823b',
  reyna: 'a3bfb853-43b2-7238-a4f1-ad90e9e46bcc',
  breach: '5f8d3a7f-467b-97f3-062c-13acf203c006',
  brimstone: '9f0d8ba9-4140-b941-57d3-a7ad57c6b417',
  fade: 'dade69b4-4f5a-8528-247b-219e5a1facd6',
  gekko: 'e370fa57-4757-3604-3648-499e1f642d3f',
  clove: '1dbf2edd-4729-0984-3115-daa5eed44993',
  iso: '0e38b510-41a8-5780-5e8f-568b2a4f2d6c',
  vyse: 'efba5359-4016-a1e5-7626-b1ae76895940',
  tejo: 'b444168c-4e35-8076-db47-ef9bf368f384',
  harbor: '95b78ed7-4637-86d9-7e41-71ba8c293152',
  deadlock: 'cc8b64c8-4b25-4ff9-6e7f-37b4da43d235',
  astra: '41fb69c1-4189-7b37-f117-bcaf1e96f1bf',
  chamber: '22697a3d-45bf-8dd7-4fec-84a9e28c69d7',
  neon: 'bb2a4828-46eb-8cd1-e765-15848195d751',
  yoru: '7f94d92c-4234-0a36-9646-3a87eb8b5c89',
  waylay: 'df1cb487-4902-002e-5c17-d28e83e78588',
};

export const MAP_CODENAME_ALIASES = {
  infinity: 'abyss',
  ascent: 'ascent',
  duality: 'bind',
  foxtrot: 'breeze',
  rook: 'corrode',
  canyon: 'fracture',
  triad: 'haven',
  port: 'icebox',
  jam: 'lotus',
  pitt: 'pearl',
  bonsai: 'split',
  plummet: 'summit',
  juliett: 'sunset',
};

export function normalizeMapKey(mapId) {
  const raw = String(mapId || '').trim().toLowerCase();
  if (!raw) return '';
  if (VALORANT_MAPS[raw]) return raw;
  return MAP_CODENAME_ALIASES[raw] || raw;
}

export function getMapVisual(mapId) {
  const key = normalizeMapKey(mapId);
  return VALORANT_MAPS[key] || null;
}

export function getAgentIconUrl(agentName) {
  const key = String(agentName || '').trim().toLowerCase();
  const id = VALORANT_AGENT_IDS[key];
  return id ? `https://media.valorant-api.com/agents/${id}/displayicon.png` : null;
}

export function formatMapTitle(mapId) {
  const vis = getMapVisual(mapId);
  if (vis) return vis.name;
  const raw = String(mapId || '').trim();
  if (!raw) return 'Map';
  const sourceMatch = raw.match(/^(?:de|cs|ar|dz)_([a-z0-9_-]+)$/i);
  if (sourceMatch) {
    return sourceMatch[1]
      .split(/[_-]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}
