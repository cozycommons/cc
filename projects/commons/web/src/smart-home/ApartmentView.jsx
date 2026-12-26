import React from 'react';
import { furnitureDimensions, seedDefaultFurniture } from './layoutSchema.js';

const TILE_X = 52;
const TILE_Y = 28;
const TILE_Z = 50;
const WALL = 2.05;
const WALL_THICK = 0.2;
const LOW_WALL = 0.52;
const THIN = 0.13;
const MAX_GAP = 4;

const project = (x, y, z = 0) => [(x - y) * TILE_X, (x + y) * TILE_Y - z * TILE_Z];
const points = (corners) => corners.map((corner) => project(...corner).map((n) => n.toFixed(1)).join()).join(' ');
const shade = (color, percent) => `color-mix(in srgb, ${color} ${percent}%, black)`;
const tint = (base, accent, percent) => `color-mix(in srgb, ${accent} ${percent}%, ${base})`;

function Face({ corners, fill, ...props }) {
  return <polygon points={points(corners)} style={{ fill }} {...props} />;
}

function Box({ x, y, z = 0, w, d, h, color }) {
  const right = x + w;
  const front = y + d;
  const top = z + h;
  return (
    <>
      <Face fill={shade(color, 85)} corners={[[x, front, z], [right, front, z], [right, front, top], [x, front, top]]} />
      <Face fill={shade(color, 70)} corners={[[right, y, z], [right, front, z], [right, front, top], [right, y, top]]} />
      <Face fill={color} corners={[[x, y, top], [right, y, top], [right, front, top], [x, front, top]]} />
    </>
  );
}

function Rug({ x, y, w, d, color }) {
  return (
    <Face
      fill={color}
      corners={[[x, y, 0.01], [x + w, y, 0.01], [x + w, y + d, 0.01], [x, y + d, 0.01]]}
    />
  );
}

function Lamp({ x, y, h, on, brightness = 0.8, kelvin = 3200 }) {
  const [cx, floor] = project(x, y);
  const [, top] = project(x, y, h);
  const warm = kelvin <= 2800;
  const glowId = warm ? 'sh-glow-warm' : kelvin >= 3800 ? 'sh-glow-day' : 'sh-glow';
  const glowRadius = Math.round(44 + brightness * 34);
  const glowOpacity = Number((0.35 + brightness * 0.65).toFixed(2));
  const shadeFill = on
    ? (warm ? '#ffd382' : kelvin >= 3800 ? '#fff6dc' : '#ffe39c')
    : 'var(--sh-lamp-off)';

  return (
    <>
      {on && (
        <ellipse
          cx={cx}
          cy={floor}
          rx={glowRadius * 0.9}
          ry={glowRadius * 0.45}
          fill={`url(#${glowId})`}
          opacity={glowOpacity * 0.55}
        />
      )}
      <ellipse cx={cx} cy={floor} rx="11" ry="6" fill="var(--sh-metal-dark)" />
      <path d={`M${cx} ${floor}V${top}`} stroke="var(--sh-metal-dark)" strokeWidth="3.5" strokeLinecap="round" />
      {on && <circle cx={cx} cy={top} r={glowRadius} fill={`url(#${glowId})`} opacity={glowOpacity} />}
      <path d={`M${cx - 11} ${top - 22}h22l8 24q-19 8-38 0z`} fill={shadeFill} />
    </>
  );
}

function VacuumPuck({ x, y, cleaning }) {
  const [cx, cy] = project(x, y, 0.06);
  return (
    <g className={cleaning ? 'sh-vacuum is-cleaning' : 'sh-vacuum'}>
      {cleaning && (
        <ellipse
          cx={cx}
          cy={cy}
          rx="26"
          ry="14"
          fill="none"
          stroke="var(--primary)"
          strokeWidth="2.5"
          strokeDasharray="6 6"
          opacity="0.7"
        />
      )}
      <ellipse cx={cx} cy={cy + 4} rx="14" ry="8" fill="var(--sh-metal-dark)" />
      <ellipse cx={cx} cy={cy} rx="14" ry="8" fill="var(--sh-white)" stroke="var(--sh-metal-dark)" strokeWidth="1.5" />
      <circle cx={cx} cy={cy} r="3" fill={cleaning ? 'var(--primary)' : 'var(--muted-foreground)'} />
    </g>
  );
}

function SoundWaves({ x, y }) {
  const [cx, cy] = project(x, y, 0.9);
  return (
    <g className="sh-sound-waves" fill="none" stroke="var(--primary)" strokeWidth="2.4" strokeLinecap="round">
      <path d={`M${cx - 10} ${cy - 8}q10 -8 20 0`} opacity="0.85" />
      <path d={`M${cx - 17} ${cy - 16}q17 -12 34 0`} opacity="0.5" />
    </g>
  );
}

function WaterRipple({ x, y }) {
  const [cx, cy] = project(x, y, 0.04);
  return (
    <g className="sh-water-ripple" fill="none" stroke="var(--destructive)" strokeWidth="2.5">
      <ellipse cx={cx} cy={cy} rx="22" ry="12" opacity="0.85" />
      <ellipse cx={cx} cy={cy} rx="38" ry="20" opacity="0.45" />
    </g>
  );
}

function renderFurniturePiece(piece) {
  const { w: rawW, h: rawH } = furnitureDimensions(piece);
  const x = piece.x * 0.1;
  const y = piece.y * 0.08;
  const w = Math.max(0.28, rawW * 0.1);
  const d = Math.max(0.24, rawH * 0.08);
  const rot = piece.rotation ?? 0;

  if (piece.type === 'rug') {
    return {
      key: piece.id,
      depth: -100,
      node: <Rug x={x} y={y} w={w} d={d} color="var(--sh-rug)" />,
    };
  }

  let node;
  switch (piece.type) {
    case 'bed': {
      const horiz = rot === 90 || rot === 270;
      const headW = horiz ? Math.min(0.18, w * 0.12) : w;
      const headD = horiz ? d : Math.min(0.16, d * 0.1);
      const headX = rot === 90 ? x + w - headW : x;
      const headY = rot === 180 ? y + d - headD : y;
      const pillowW = horiz ? Math.min(0.42, w * 0.22) : Math.max(0.2, w * 0.38);
      const pillowD = horiz ? Math.max(0.2, d * 0.38) : Math.min(0.42, d * 0.2);
      const p1x = horiz ? (rot === 90 ? x + w - headW - pillowW - 0.08 : x + headW + 0.08) : x + w * 0.08;
      const p1y = horiz ? y + d * 0.08 : (rot === 180 ? y + d - headD - pillowD - 0.08 : y + headD + 0.08);
      const p2x = horiz ? p1x : x + w * 0.54;
      const p2y = horiz ? y + d * 0.54 : p1y;
      const duvetX = horiz ? (rot === 90 ? x + 0.04 : x + w * 0.28) : x + 0.04;
      const duvetY = horiz ? y + 0.04 : (rot === 180 ? y + 0.04 : y + d * 0.26);
      const duvetW = horiz ? w * 0.68 : w - 0.08;
      const duvetD = horiz ? d - 0.08 : d * 0.7;

      node = (
        <>
          <Box x={x} y={y} w={w} d={d} h={0.4} color="var(--sh-wood)" />
          <Box x={headX} y={headY} w={headW} d={headD} h={1.0} color="var(--sh-wood)" />
          <Box x={p1x} y={p1y} z={0.4} w={pillowW} d={pillowD} h={0.15} color="var(--sh-white)" />
          <Box x={p2x} y={p2y} z={0.4} w={pillowW} d={pillowD} h={0.15} color="var(--sh-white)" />
          <Box x={duvetX} y={duvetY} z={0.4} w={duvetW} d={duvetD} h={0.22} color="var(--sh-green)" />
        </>
      );
      break;
    }
    case 'sofa': {
      const horiz = rot === 90 || rot === 270;
      const backW = horiz ? Math.min(0.26, w * 0.28) : w;
      const backD = horiz ? d : Math.min(0.24, d * 0.28);
      const backX = rot === 90 ? x + w - backW : x;
      const backY = rot === 180 ? y + d - backD : y;
      node = (
        <>
          <Box x={x} y={y} w={w} d={d} h={0.4} color="var(--sh-sofa)" />
          <Box x={backX} y={backY} w={backW} d={backD} h={0.82} color="var(--sh-sofa)" />
          <Box x={x + w * 0.1} y={y + d * 0.2} z={0.4} w={Math.min(0.42, w * 0.24)} d={Math.min(0.28, d * 0.35)} h={0.24} color="var(--sh-orange)" />
          <Box x={x + w * 0.68} y={y + d * 0.2} z={0.4} w={Math.min(0.38, w * 0.22)} d={Math.min(0.26, d * 0.32)} h={0.22} color="var(--sh-green)" />
        </>
      );
      break;
    }
    case 'desk': {
      const monW = Math.min(0.16, w * 0.24);
      const monD = Math.min(0.56, d * 0.38);
      node = (
        <>
          <Box x={x} y={y} w={w} d={d} h={0.72} color="var(--sh-wood)" />
          <Box x={x + w * 0.22} y={y + (d - monD) / 2} z={0.72} w={monW} d={monD} h={0.36} color="var(--sh-metal-dark)" />
        </>
      );
      break;
    }
    case 'chair':
      node = <Box x={x} y={y} w={w} d={d} h={0.48} color="var(--sh-green)" />;
      break;
    case 'coffee_table':
      node = <Box x={x} y={y} w={w} d={d} h={0.3} color="var(--sh-wood)" />;
      break;
    case 'dining_table':
      node = <Box x={x} y={y} w={w} d={d} h={0.74} color="var(--sh-wood)" />;
      break;
    case 'nightstand':
      node = <Box x={x} y={y} w={w} d={d} h={0.52} color="var(--sh-wood)" />;
      break;
    case 'kitchen_counter':
      node = (
        <>
          <Box x={x} y={y} w={w} d={d} h={0.82} color="var(--sh-white)" />
          <Box x={x + w * 0.2} y={y + d * 0.28} z={0.82} w={w * 0.56} d={d * 0.36} h={0.04} color="var(--sh-metal)" />
        </>
      );
      break;
    case 'island':
      node = (
        <>
          <Box x={x} y={y} w={w} d={d} h={0.76} color="var(--sh-wood)" />
          <Box x={x - 0.04} y={y - 0.04} z={0.76} w={w + 0.08} d={d + 0.08} h={0.07} color="var(--sh-white)" />
        </>
      );
      break;
    case 'fridge':
      node = <Box x={x} y={y} w={w} d={d} h={1.52} color="var(--sh-metal)" />;
      break;
    case 'vanity':
      node = (
        <>
          <Box x={x} y={y} w={w} d={d} h={0.72} color="var(--sh-white)" />
          <Box x={x + w * 0.16} y={y + d * 0.2} z={0.72} w={w * 0.44} d={d * 0.56} h={0.05} color="var(--sh-metal)" />
        </>
      );
      break;
    case 'tub':
      node = (
        <>
          <Box x={x} y={y} w={w} d={d} h={0.42} color="var(--sh-white)" />
          <Box x={x + w * 0.1} y={y + d * 0.1} z={0.42} w={w * 0.8} d={d * 0.8} h={0.03} color="var(--sh-water)" />
        </>
      );
      break;
    case 'plant':
      node = (
        <>
          <Box x={x + w * 0.18} y={y + d * 0.18} w={w * 0.64} d={d * 0.64} h={0.34} color="var(--sh-orange)" />
          <Box x={x + w * 0.1} y={y + d * 0.1} z={0.34} w={w * 0.8} d={d * 0.8} h={0.46} color="var(--sh-green)" />
        </>
      );
      break;
    case 'console':
    default:
      node = <Box x={x} y={y} w={w} d={d} h={0.76} color="var(--sh-wood)" />;
      break;
  }

  return {
    key: piece.id,
    depth: x + y + (w + d) / 2,
    node,
  };
}

function FloorPattern({ room }) {
  const isTile = /kitchen|bath/i.test(room.id) || /kitchen|bath/i.test(room.name);
  const lines = [];
  const stepX = isTile ? 0.65 : 0.72;
  for (let x = room.x + stepX; x < room.x + room.w - 0.1; x += stepX) {
    const [x1, y1] = project(x, room.y, 0.005);
    const [x2, y2] = project(x, room.y + room.h, 0.005);
    lines.push(<line key={`x-${x.toFixed(2)}`} x1={x1} y1={y1} x2={x2} y2={y2} />);
  }
  if (isTile) {
    for (let y = room.y + 0.65; y < room.y + room.h - 0.1; y += 0.65) {
      const [x1, y1] = project(room.x, y, 0.005);
      const [x2, y2] = project(room.x + room.w, y, 0.005);
      lines.push(<line key={`y-${y.toFixed(2)}`} x1={x1} y1={y1} x2={x2} y2={y2} />);
    }
  }
  return <g className="sh-floor-grain" aria-hidden="true">{lines}</g>;
}

function roomFloorFill(room) {
  if (room.wet) return 'var(--sh-floor-wet)';
  if (!room.lit) return 'var(--sh-floor)';
  const strength = Math.round(32 + (room.brightness ?? 0.75) * 68);
  const target = (room.kelvin ?? 3200) <= 2800
    ? 'var(--sh-floor-warm)'
    : (room.kelvin ?? 3200) >= 3800
      ? 'var(--sh-floor-cool)'
      : 'var(--sh-floor-lit)';
  return tint('var(--sh-floor)', target, strength);
}

function roomWallFill(room) {
  if (!room.lit) return 'var(--sh-wall)';
  const strength = Math.round(28 + (room.brightness ?? 0.75) * 72);
  const target = (room.kelvin ?? 3200) <= 2800 ? 'var(--sh-wall-warm)' : 'var(--sh-wall-lit)';
  return tint('var(--sh-wall)', target, strength);
}

function closeGaps(rooms) {
  const reach = (edge, starts) => Math.min(...starts.filter((start) => start >= edge && start - edge <= MAX_GAP), Infinity);
  return rooms.map((room) => {
    const right = reach(room.x + room.w, rooms.map(({ x }) => x));
    const front = reach(room.y + room.h, rooms.map(({ y }) => y));
    return {
      ...room,
      w: right === Infinity ? room.w : right - room.x,
      h: front === Infinity ? room.h : front - room.y,
    };
  });
}

function innerWalls(room, westEdge, northEdge) {
  const walls = [];
  const add = (key, x, y, w, d) => walls.push({
    key: `${room.id}-${key}`,
    depth: x + y + (w + d) / 2,
    node: <Box x={x} y={y} w={w} d={d} h={LOW_WALL} color="var(--sh-wall)" />,
  });
  if (room.x > westEdge) {
    const run = room.h * 0.31;
    for (const [key, start] of [['w1', room.y], ['w2', room.y + room.h - run]]) add(key, room.x, start, THIN, run);
  }
  if (room.y > northEdge) {
    const run = room.w * 0.31;
    for (const [key, start] of [['n1', room.x], ['n2', room.x + room.w - run]]) add(key, start, room.y, run, THIN);
  }
  return walls;
}

function OuterWalls({ room, west, north, nightSky }) {
  const { x, y, w, h } = room;
  const right = x + w;
  const front = y + h;
  const color = roomWallFill(room);
  const sky = nightSky ? 'var(--sh-sky-night)' : 'var(--sh-sky)';
  const explicitWindows = Array.isArray(room.windows) ? room.windows : null;
  const hasNorthWindow = north && (explicitWindows ? explicitWindows.includes('north') : true);
  const hasWestWindow = west && Boolean(explicitWindows?.includes('west'));
  const winStart = x + w * 0.24;
  const winEnd = x + w * 0.78;
  const westWinStart = y + h * 0.24;
  const westWinEnd = y + h * 0.76;
  const ptacStart = x + w * 0.34;
  const ptacWidth = Math.min(1.15, w * 0.36);

  return (
    <>
      {west && (
        <>
          <Face fill={shade(color, 90)} corners={[[x, y, 0], [x, front, 0], [x, front, WALL], [x, y, WALL]]} />
          <Face fill="var(--sh-wall-cap)" corners={[[x - WALL_THICK, y, WALL], [x, y, WALL], [x, front, WALL], [x - WALL_THICK, front, WALL]]} />
          <Face fill={shade('var(--sh-wall)', 78)} corners={[[x - WALL_THICK, front, 0], [x, front, 0], [x, front, WALL], [x - WALL_THICK, front, WALL]]} />
          {hasWestWindow && (
            <Face
              fill={sky}
              stroke="var(--sh-white)"
              strokeWidth="3.2"
              corners={[[x, westWinStart, 0.86], [x, westWinEnd, 0.86], [x, westWinEnd, 1.72], [x, westWinStart, 1.72]]}
            />
          )}
        </>
      )}
      {north && (
        <>
          <Face fill={color} corners={[[x, y, 0], [right, y, 0], [right, y, WALL], [x, y, WALL]]} />
          <Face
            fill="var(--sh-wall-cap)"
            corners={[[west ? x - WALL_THICK : x, y - WALL_THICK, WALL], [right, y - WALL_THICK, WALL], [right, y, WALL], [west ? x - WALL_THICK : x, y, WALL]]}
          />
          {hasNorthWindow && (
            <Face
              fill={sky}
              stroke="var(--sh-white)"
              strokeWidth="3.2"
              corners={[[winStart, y, 0.86], [winEnd, y, 0.86], [winEnd, y, 1.72], [winStart, y, 1.72]]}
            />
          )}
          {hasNorthWindow && room.windowOpen && (
            <>
              <Face
                fill="color-mix(in srgb, var(--sh-sky) 65%, white)"
                stroke="var(--sh-white)"
                strokeWidth="2.2"
                corners={[[winStart, y, 0.86], [winStart + (winEnd - winStart) * 0.45, y + 0.24, 0.86], [winStart + (winEnd - winStart) * 0.45, y + 0.24, 1.72], [winStart, y, 1.72]]}
              />
              <path
                d={`M${project(winStart + 0.35, y + 0.15, 1.32).join(' ')} q22 10 38 4`}
                fill="none"
                stroke="var(--sh-sky)"
                strokeWidth="2.8"
                strokeLinecap="round"
                opacity="0.9"
              />
            </>
          )}
          {room.devices?.some((device) => device.category === 'climate') && (
            <g>
              <Box x={ptacStart} y={y + 0.02} z={0.04} w={ptacWidth} d={0.22} h={0.56} color="var(--sh-white)" />
              {room.heating && (
                <Face
                  fill="var(--sh-orange)"
                  corners={[[ptacStart + 0.1, y + 0.06, 0.61], [ptacStart + ptacWidth - 0.1, y + 0.06, 0.61], [ptacStart + ptacWidth - 0.1, y + 0.18, 0.61], [ptacStart + 0.1, y + 0.18, 0.61]]}
                />
              )}
            </g>
          )}
        </>
      )}
    </>
  );
}

const floorOf = ({ x, y, w, h }) => [[x, y, 0], [x + w, y, 0], [x + w, y + h, 0], [x, y + h, 0]];

export default function ApartmentView({
  rooms: source,
  furniture: customFurniture,
  selectedId,
  onSelect,
  onToggleDevice,
  mode = 'Home',
}) {
  if (!source.length) return null;
  const nightSky = mode === 'Sleep' || mode === 'Movie';
  const closedSource = closeGaps(source);
  const rooms = closedSource.map((room) => ({
    ...room,
    x: room.x * 0.1,
    y: room.y * 0.08,
    w: room.w * 0.1,
    h: room.h * 0.08,
  }));
  const westEdge = Math.min(...rooms.map((room) => room.x));
  const northEdge = Math.min(...rooms.map((room) => room.y));

  const furnitureList = Array.isArray(customFurniture)
    ? customFurniture
    : seedDefaultFurniture(closedSource);

  const items = [
    ...furnitureList.map(renderFurniturePiece),
    ...rooms.flatMap((room) => innerWalls(room, westEdge, northEdge)),
  ];
  const lampHits = [];

  for (const room of rooms) {
    if (room.wet) {
      items.push({
        key: `${room.id}-wet`,
        depth: room.x + room.y + room.w + room.h + 1,
        node: <WaterRipple x={room.x + room.w * 0.64} y={room.y + room.h * 0.56} />,
      });
    }
    if (room.playing) {
      items.push({
        key: `${room.id}-sound`,
        depth: room.x + room.y + room.w * 0.5 + room.h * 0.5,
        node: <SoundWaves x={room.x + room.w * 0.56} y={room.y + room.h * 0.52} />,
      });
    }
    for (const device of room.devices ?? []) {
      if (device.category === 'vacuum') {
        const vx = Math.min(room.x + room.w - 0.35, Math.max(room.x + 0.35, device.x_pct * 0.1));
        const vy = Math.min(room.y + room.h - 0.35, Math.max(room.y + 0.35, device.y_pct * 0.08));
        items.push({
          key: device.entity_id,
          depth: vx + vy + 0.25,
          node: <VacuumPuck x={vx} y={vy} cleaning={device.state === 'cleaning'} />,
        });
        continue;
      }
      const standing = /lamp|nightstand|office light/i.test(device.name) && ['light', 'plug'].includes(device.category);
      if (!standing) continue;
      const x = Math.min(room.x + room.w - 0.32, Math.max(room.x + 0.32, device.x_pct * 0.1));
      const y = Math.min(room.y + room.h - 0.32, Math.max(room.y + 0.32, device.y_pct * 0.08));
      const pct = typeof device.attributes?.brightness === 'number' ? device.attributes.brightness / 100 : 0.8;
      items.push({
        key: device.entity_id,
        depth: x + y + 0.4,
        node: (
          <Lamp
            x={x}
            y={y}
            h={1.48}
            on={device.state === 'on'}
            brightness={pct}
            kelvin={device.attributes?.kelvin ?? 3200}
          />
        ),
      });
      if (onToggleDevice) {
        const [cx, top] = project(x, y, 1.48);
        lampHits.push({ device, cx, cy: top - 10 });
      }
    }
  }

  items.sort((a, b) => a.depth - b.depth);

  const corners = rooms.flatMap((room) => [
    project(room.x - WALL_THICK, room.y - WALL_THICK, WALL),
    project(room.x + room.w, room.y - WALL_THICK, WALL),
    project(room.x - WALL_THICK, room.y + room.h, WALL),
    project(room.x + room.w, room.y + room.h, -0.58),
  ]);
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const left = Math.min(...xs) - 18;
  const top = Math.min(...ys) - 12;
  const viewBox = [left, top, Math.max(...xs) + 18 - left, Math.max(...ys) + 20 - top].map(Math.round).join(' ');

  return (
    <svg className="sh-apartment" viewBox={viewBox} role="group" aria-label="Apartment rooms">
      <defs>
        <radialGradient id="sh-glow">
          <stop stopColor="#ffd98a" stopOpacity=".72" />
          <stop offset="1" stopColor="#ffd98a" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="sh-glow-warm">
          <stop stopColor="#ffba66" stopOpacity=".78" />
          <stop offset="1" stopColor="#ffba66" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="sh-glow-day">
          <stop stopColor="#fff2c9" stopOpacity=".75" />
          <stop offset="1" stopColor="#fff2c9" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g aria-hidden="true">
        {rooms.map((room) => (
          <Face
            key={`${room.id}-shadow`}
            fill="var(--sh-drop)"
            corners={[
              [room.x + 0.14, room.y + 0.14, -0.44],
              [room.x + room.w + 0.14, room.y + 0.14, -0.44],
              [room.x + room.w + 0.14, room.y + room.h + 0.14, -0.44],
              [room.x + 0.14, room.y + room.h + 0.14, -0.44],
            ]}
          />
        ))}
        {rooms.map((room) => {
          const right = room.x + room.w;
          const front = room.y + room.h;
          return (
            <React.Fragment key={room.id}>
              <Face fill="var(--sh-slab)" corners={[[room.x, front, 0], [right, front, 0], [right, front, -0.36], [room.x, front, -0.36]]} />
              <Face fill={shade('var(--sh-slab)', 80)} corners={[[right, room.y, 0], [right, front, 0], [right, front, -0.36], [right, room.y, -0.36]]} />
            </React.Fragment>
          );
        })}
        {rooms.map((room) => (
          <React.Fragment key={room.id}>
            <Face className="sh-floor" fill={roomFloorFill(room)} corners={floorOf(room)} />
            <FloorPattern room={room} />
          </React.Fragment>
        ))}
        {rooms.map((room) => (
          <OuterWalls
            key={room.id}
            room={room}
            west={room.x === westEdge}
            north={room.y === northEdge}
            nightSky={nightSky}
          />
        ))}
        {items.map(({ key, node }) => <React.Fragment key={key}>{node}</React.Fragment>)}
      </g>
      {rooms.map((room) => {
        const select = () => onSelect?.(room.id);
        return (
          <g
            key={room.id}
            className={`sh-room ${room.wet ? 'is-wet' : ''}`}
            role="button"
            tabIndex={0}
            aria-pressed={room.id === selectedId}
            aria-label={room.temperature === null ? room.name : `${room.name}, ${room.temperature}°`}
            onClick={select}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              select();
            }}
          >
            <polygon className="sh-room-area" points={points(floorOf(room))} />
          </g>
        );
      })}
      {lampHits.length > 0 && (
        <g className="sh-lamp-hits" aria-hidden="true">
          {lampHits.map(({ device, cx, cy }) => (
            <circle
              key={device.entity_id}
              className="sh-lamp-hit"
              cx={cx}
              cy={cy}
              r="28"
              onClick={(event) => {
                event.stopPropagation();
                onToggleDevice(device);
              }}
            >
              <title>{`${device.name}: ${device.state === 'on' ? 'On' : 'Off'}`}</title>
            </circle>
          ))}
        </g>
      )}
      <g className="sh-room-labels" aria-hidden="true">
        {rooms.map((room) => {
          const [cx, cy] = project(room.x + room.w / 2, room.y + room.h * 0.78);
          const tagText = room.temperature === null ? room.name : `${room.name} ${room.temperature}°`;
          const width = tagText.length * 14.5 + 64;
          const selected = room.id === selectedId;
          return (
            <g
              key={room.id}
              className={`sh-room-label ${selected ? 'is-selected' : ''} ${room.wet ? 'is-wet' : ''}`}
              onClick={() => onSelect?.(room.id)}
            >
              <rect x={cx - width / 2} y={cy - 25} width={width} height="50" rx="25" />
              <circle
                className={`sh-room-dot ${room.wet ? 'is-wet' : room.lit ? 'is-lit' : ''}`}
                cx={cx - width / 2 + 22}
                cy={cy}
                r="7"
              />
              <text x={cx + 8} y={cy} textAnchor="middle" dominantBaseline="central">{tagText}</text>
            </g>
          );
        })}
      </g>
    </svg>
  );
}
