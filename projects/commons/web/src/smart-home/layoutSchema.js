// Smart Home v2 layout schema, furniture catalog, auto-seeding, local persistence,
// and agent import instructions.
//
// Coordinates across rooms, furniture, and device_pins all share one 0..100 canvas
// so 2D editing, isometric 3D projection, LLM floor-plan conversion, and future AR
// RoomPlan imports use the exact same coordinate system.

export const LAYOUT_STORAGE_KEY = 'cozy.smartHome.layout.v2';
export const WINDOW_EDGES = ['north', 'west', 'east', 'south'];

export const FURNITURE_CATALOG = [
  { type: 'sofa', label: 'Sofa', w: 22, h: 11, color: 'sofa' },
  { type: 'coffee_table', label: 'Coffee table', w: 13, h: 8, color: 'wood' },
  { type: 'desk', label: 'Desk', w: 9, h: 19, color: 'wood' },
  { type: 'chair', label: 'Chair', w: 6, h: 6, color: 'green' },
  { type: 'bed', label: 'Bed', w: 20, h: 28, color: 'green' },
  { type: 'nightstand', label: 'Nightstand', w: 6, h: 7, color: 'wood' },
  { type: 'kitchen_counter', label: 'Counter', w: 8, h: 18, color: 'white' },
  { type: 'island', label: 'Kitchen island', w: 12, h: 8, color: 'wood' },
  { type: 'fridge', label: 'Fridge', w: 8, h: 9, color: 'metal' },
  { type: 'dining_table', label: 'Dining table', w: 14, h: 10, color: 'wood' },
  { type: 'vanity', label: 'Vanity', w: 14, h: 7, color: 'white' },
  { type: 'tub', label: 'Tub', w: 14, h: 19, color: 'water' },
  { type: 'console', label: 'Console', w: 7, h: 9, color: 'wood' },
  { type: 'plant', label: 'Plant', w: 5, h: 5, color: 'green' },
  { type: 'rug', label: 'Rug', w: 24, h: 20, color: 'rug' },
];

const FURNITURE_TYPES = new Set(FURNITURE_CATALOG.map((item) => item.type));
const WINDOW_EDGE_SET = new Set(WINDOW_EDGES);
const ROTATIONS = new Set([0, 90, 180, 270]);

const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
const round1 = (value) => Math.round(value * 10) / 10;

export function furnitureDimensions(item) {
  const rotated = item.rotation === 90 || item.rotation === 270;
  return {
    w: rotated ? item.h : item.w,
    h: rotated ? item.w : item.h,
  };
}

export function seedDefaultFurniture(rooms) {
  const items = [];
  const add = (room, idSuffix, type, rx, ry, w, h, rotation = 0) => {
    const fw = Math.min(w, Math.max(3, room.w - 3));
    const fh = Math.min(h, Math.max(3, room.h - 3));
    const x = clamp(room.x + rx * room.w, room.x + 1, room.x + room.w - fw - 1);
    const y = clamp(room.y + ry * room.h, room.y + 1, room.y + room.h - fh - 1);
    items.push({
      id: `${room.id}-${idSuffix}`,
      type,
      room: room.id,
      x: round1(x),
      y: round1(y),
      w: round1(fw),
      h: round1(fh),
      rotation,
    });
  };

  for (const room of rooms) {
    const key = `${room.id} ${room.name}`;
    if (/bath/i.test(key)) {
      add(room, 'vanity', 'vanity', 0.08, 0.08, 14, 7);
      add(room, 'tub', 'tub', 0.56, 0.34, 15, 19);
    } else if (/bed/i.test(key)) {
      if (room.w >= 28 && room.h >= 34) {
        add(room, 'rug', 'rug', 0.14, 0.14, Math.min(26, room.w * 0.68), Math.min(28, room.h * 0.56));
      }
      add(room, 'bed', 'bed', 0.22, 0.08, 20, 30);
      if (room.w >= 28) {
        add(room, 'nightstand', 'nightstand', 0.74, 0.14, 6, 7);
      }
    } else if (/kitchen/i.test(key)) {
      add(room, 'counter', 'kitchen_counter', 0.06, 0.08, 8, 16);
      add(room, 'fridge', 'fridge', 0.06, 0.62, 8, 9);
      if (room.w >= 22) {
        add(room, 'island', 'island', 0.48, 0.34, 11, 8);
      }
    } else if (/living|office|studio/i.test(key)) {
      if (room.w >= 32 && room.h >= 34) {
        add(room, 'rug', 'rug', 0.36, 0.18, Math.min(26, room.w * 0.55), Math.min(26, room.h * 0.5));
      }
      add(room, 'desk', 'desk', 0.06, 0.16, 8, 22);
      add(room, 'chair', 'chair', 0.24, 0.34, 6, 6);
      add(room, 'sofa', 'sofa', 0.42, 0.1, 22, 11);
      add(room, 'coffee', 'coffee_table', 0.48, 0.48, 14, 8);
    } else if (/entry|hall/i.test(key)) {
      add(room, 'console', 'console', 0.14, 0.56, 6, 9);
    }
  }
  return items;
}

export function normalizeLayoutInput(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rooms) || raw.rooms.length === 0) {
    throw new Error('Layout JSON must contain a non-empty "rooms" array.');
  }

  const seenRoomIds = new Set();
  const rooms = raw.rooms.slice(0, 20).map((room, idx) => {
    const baseId = String(room?.id || `room_${idx + 1}`).trim().slice(0, 48) || `room_${idx + 1}`;
    let id = baseId;
    while (seenRoomIds.has(id)) id = `${baseId}_${idx + 1}`;
    seenRoomIds.add(id);

    const name = String(room?.name || `Room ${idx + 1}`).trim().slice(0, 60) || `Room ${idx + 1}`;
    const x = round1(clamp(Number(room?.x) || 0, 0, 95));
    const y = round1(clamp(Number(room?.y) || 0, 0, 95));
    const w = round1(clamp(Number(room?.w) || 24, 4, 100 - x));
    const h = round1(clamp(Number(room?.h) || 28, 4, 100 - y));

    const item = { id, name, x, y, w, h };
    if (Array.isArray(room?.windows)) {
      item.windows = [...new Set(room.windows.filter((edge) => WINDOW_EDGE_SET.has(edge)))];
    }
    return item;
  });

  const result = { version: 2, rooms };

  if (Array.isArray(raw.furniture)) {
    const seenFurnIds = new Set();
    result.furniture = raw.furniture
      .slice(0, 60)
      .filter((piece) => piece && FURNITURE_TYPES.has(piece.type))
      .map((piece, idx) => {
        const baseId = String(piece.id || `${piece.type}_${idx + 1}`).trim().slice(0, 48);
        let id = baseId;
        while (seenFurnIds.has(id)) id = `${baseId}_${idx + 1}`;
        seenFurnIds.add(id);

        const x = round1(clamp(Number(piece.x) || 0, 0, 98));
        const y = round1(clamp(Number(piece.y) || 0, 0, 98));
        const w = round1(clamp(Number(piece.w) || 10, 2, 100 - x));
        const h = round1(clamp(Number(piece.h) || 10, 2, 100 - y));
        const rotation = ROTATIONS.has(Number(piece.rotation)) ? Number(piece.rotation) : 0;

        const cleaned = { id, type: piece.type, x, y, w, h, rotation };
        if (typeof piece.room === 'string' && piece.room.trim()) {
          cleaned.room = piece.room.trim().slice(0, 48);
        }
        if (typeof piece.label === 'string' && piece.label.trim()) {
          cleaned.label = piece.label.trim().slice(0, 40);
        }
        return cleaned;
      });
  }

  let devicePins = null;
  if (raw.device_pins && typeof raw.device_pins === 'object' && !Array.isArray(raw.device_pins)) {
    const cleanedPins = {};
    for (const [entityId, coords] of Object.entries(raw.device_pins)) {
      if (!entityId || !coords || typeof coords !== 'object') continue;
      const xPct = Number(coords.x_pct);
      const yPct = Number(coords.y_pct);
      if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) continue;
      cleanedPins[entityId.trim().slice(0, 120)] = {
        x_pct: round1(clamp(xPct, 0, 100)),
        y_pct: round1(clamp(yPct, 0, 100)),
      };
    }
    if (Object.keys(cleanedPins).length > 0) {
      devicePins = cleanedPins;
    }
  }

  return { layout: result, devicePins };
}

export function hydrateEditableLayout(layout) {
  if (!layout?.rooms?.length) return { version: 2, rooms: [], furniture: [] };
  const northEdge = Math.min(...layout.rooms.map((room) => room.y));
  const rooms = layout.rooms.map((room) => ({
    ...room,
    windows: Array.isArray(room.windows) ? [...room.windows] : (room.y <= northEdge + 0.5 ? ['north'] : []),
  }));
  const furniture = Array.isArray(layout.furniture) && layout.furniture.length > 0
    ? layout.furniture.map((piece) => ({ ...piece }))
    : seedDefaultFurniture(rooms);
  return { version: 2, rooms, furniture };
}

export function roomAtPoint(rooms, xPct, yPct) {
  if (!rooms?.length) return null;
  const hit = rooms.find(
    (room) => xPct >= room.x && xPct <= room.x + room.w && yPct >= room.y && yPct <= room.y + room.h,
  );
  if (hit) return hit.id;
  let closest = rooms[0];
  let bestDist = Infinity;
  for (const room of rooms) {
    const cx = room.x + room.w / 2;
    const cy = room.y + room.h / 2;
    const dist = (cx - xPct) ** 2 + (cy - yPct) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      closest = room;
    }
  }
  return closest?.id ?? null;
}

export function remapDevicesToLayout(devices, layout, devicePins = {}) {
  const rooms = layout?.rooms ?? [];
  if (!rooms.length) return devices;

  const findRoom = (roomId) => rooms.find(
    (room) => room.id === roomId || (roomId === 'bath' && room.id === 'bathroom') || (roomId === 'bathroom' && room.id === 'bath'),
  );

  return devices.map((device, index) => {
    const override = devicePins?.[device.entity_id];
    if (override && Number.isFinite(override.x_pct) && Number.isFinite(override.y_pct)) {
      const assignedRoom = roomAtPoint(rooms, override.x_pct, override.y_pct) ?? device.room;
      return {
        ...device,
        room: assignedRoom,
        x_pct: override.x_pct,
        y_pct: override.y_pct,
      };
    }

    const targetRoom = findRoom(device.room) ?? rooms[0];
    const inside = device.x_pct >= targetRoom.x + 1
      && device.x_pct <= targetRoom.x + targetRoom.w - 1
      && device.y_pct >= targetRoom.y + 1
      && device.y_pct <= targetRoom.y + targetRoom.h - 1;

    if (inside) {
      return { ...device, room: targetRoom.id };
    }

    const col = (index % 3) * 0.26 + 0.24;
    const row = (Math.floor(index / 3) % 3) * 0.24 + 0.26;
    return {
      ...device,
      room: targetRoom.id,
      x_pct: round1(targetRoom.x + targetRoom.w * col),
      y_pct: round1(targetRoom.y + targetRoom.h * row),
    };
  });
}

export function loadSavedLocalLayout() {
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    return normalizeLayoutInput(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveLocalLayout(layout, devicePins = {}) {
  try {
    const payload = {
      version: 2,
      rooms: layout.rooms,
      ...(layout.furniture ? { furniture: layout.furniture } : {}),
      ...(devicePins && Object.keys(devicePins).length > 0 ? { device_pins: devicePins } : {}),
    };
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function clearLocalLayout() {
  try {
    window.localStorage.removeItem(LAYOUT_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function buildAgentImportPrompt() {
  return [
    'Find the floor plan for [BUILDING NAME, UNIT / LINE] using a browser (StreetEasy, Zillow, or the building site) or from the attached floor plan image / room photos.',
    '',
    'Convert it into Cozy Smart Home Layout JSON (version 2) on a 0..100 x 0..100 coordinate grid (origin top-left; orient the main exterior window wall along the top/north edge when practical):',
    '',
    '{',
    '  "version": 2,',
    '  "rooms": [',
    '    { "id": "bedroom", "name": "Bedroom", "x": 0, "y": 0, "w": 35, "h": 65, "windows": ["north"] },',
    '    { "id": "living_room", "name": "Living Room", "x": 35, "y": 0, "w": 45, "h": 65, "windows": ["north"] }',
    '  ],',
    '  "furniture": [',
    '    { "id": "bed-1", "type": "bed", "room": "bedroom", "x": 6, "y": 10, "w": 20, "h": 28, "rotation": 0 },',
    '    { "id": "sofa-1", "type": "sofa", "room": "living_room", "x": 48, "y": 14, "w": 22, "h": 11, "rotation": 0 }',
    '  ],',
    '  "device_pins": {',
    '    "switch.office_light": { "x_pct": 40, "y_pct": 24 },',
    '    "switch.living_room_corner_lamp": { "x_pct": 72, "y_pct": 20 }',
    '  }',
    '}',
    '',
    'Rules:',
    '- Use labeled room dimensions (ft/in) to keep room aspect ratios accurate. Adjacent rooms should touch cleanly without gaps.',
    '- Allowed room window edges: "north", "west", "east", "south".',
    `- Allowed furniture types: ${FURNITURE_CATALOG.map((item) => item.type).join(', ')}.`,
    '- Allowed rotation values: 0, 90, 180, 270.',
    '- Keep private addresses, unit numbers, and photos out of public Git repos.',
    '- Validate and apply with `python3 scripts/smart-home-cli.py validate <file>` and `push <file>` (or paste the JSON in Edit layout).',
  ].join('\n');
}
