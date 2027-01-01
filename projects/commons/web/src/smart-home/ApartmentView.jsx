import React from 'react';

const TILE_X = 52;
const TILE_Y = 28;
const TILE_Z = 50;
const WALL = 2;
const LOW_WALL = 0.55;
const THIN = 0.14;
const MAX_GAP = 4;

const project = (x, y, z = 0) => [(x - y) * TILE_X, (x + y) * TILE_Y - z * TILE_Z];
const points = (corners) => corners.map((corner) => project(...corner).map((n) => n.toFixed(1)).join()).join(' ');
const shade = (color, percent) => `color-mix(in srgb, ${color} ${percent}%, black)`;

function Face({ corners, fill, ...props }) {
  return <polygon points={points(corners)} style={{ fill }} {...props} />;
}

function Box({ x, y, z = 0, w, d, h, color }) {
  const right = x + w;
  const front = y + d;
  const top = z + h;
  return (
    <>
      <Face fill={shade(color, 84)} corners={[[x, front, z], [right, front, z], [right, front, top], [x, front, top]]} />
      <Face fill={shade(color, 68)} corners={[[right, y, z], [right, front, z], [right, front, top], [right, y, top]]} />
      <Face fill={color} corners={[[x, y, top], [right, y, top], [right, front, top], [x, front, top]]} />
    </>
  );
}

function Lamp({ x, y, h, on }) {
  const [cx, floor] = project(x, y);
  const [, top] = project(x, y, h);
  return (
    <>
      <ellipse cx={cx} cy={floor} rx="11" ry="6" fill="#4a3b30" />
      <path d={`M${cx} ${floor}V${top}`} stroke="#4a3b30" strokeWidth="4" />
      {on && <circle cx={cx} cy={top} r="62" fill="url(#sh-glow)" />}
      <path d={`M${cx - 11} ${top - 24}h22l9 27q-20 9-40 0z`} fill={on ? '#ffdf8e' : '#a59c8e'} />
    </>
  );
}

const FURNITURE = [
  [/bath/i, [
    { at: [0.08, 0.08], size: [1.5, 0.6, 0.7], color: 'white' },
    { at: [0.6, 0.45], size: [1.4, 1.6, 0.4], color: 'white', on: [{ at: [0.15, 0.15, 0.4], size: [1.1, 1.3, 0.02], color: 'water' }] },
  ]],
  [/bed/i, [
    { at: [0.28, 0.05], size: [2, 0.15, 1], color: 'wood' },
    {
      at: [0.28, 0.08],
      size: [2, 2.6, 0.42],
      color: 'wood',
      on: [
        { at: [0.12, 0.08, 0.42], size: [0.8, 0.42, 0.16], color: 'white' },
        { at: [1.08, 0.08, 0.42], size: [0.8, 0.42, 0.16], color: 'white' },
        { at: [0.05, 0.6, 0.42], size: [1.9, 1.95, 0.2], color: 'green' },
      ],
    },
  ]],
  [/kitchen/i, [
    { at: [0.06, 0.05], size: [0.8, 1.15, 0.8], color: 'white' },
    { at: [0.06, 0.6], size: [0.85, 0.75, 1.5], color: 'metal' },
  ]],
  [/living|office|studio/i, [
    { at: [0.05, 0.1], size: [0.8, 1.9, 0.75], color: 'wood' },
    { at: [0.24, 0.25], size: [0.55, 0.55, 0.5], color: 'green' },
    { at: [0.45, 0.06], size: [2.4, 0.22, 0.85], color: 'white' },
    { at: [0.45, 0.1], size: [2.4, 0.85, 0.42], color: 'white', on: [{ at: [0.2, 0.15, 0.42], size: [0.5, 0.3, 0.3], color: 'orange' }] },
    { at: [0.5, 0.46], size: [1.5, 0.7, 0.32], color: 'wood' },
  ]],
  [/entry|hall/i, [{ at: [0.12, 0.6], size: [0.55, 0.75, 0.8], color: 'wood' }]],
];

function furnish(room) {
  const kind = FURNITURE.find(([match]) => match.test(room.id) || match.test(room.name));
  return (kind?.[1] ?? []).flatMap(({ at, size: [w, d, h], color, on = [] }, index) => {
    if (w > room.w || d > room.h) return [];
    const x = Math.min(room.x + at[0] * room.w, room.x + room.w - w);
    const y = Math.min(room.y + at[1] * room.h, room.y + room.h - d);
    return [{
      key: `${room.id}-${index}`,
      depth: x + y + (w + d) / 2,
      node: (
        <>
          <Box x={x} y={y} w={w} d={d} h={h} color={`var(--sh-${color})`} />
          {on.map((part) => (
            <Box
              key={part.at.join()}
              x={x + part.at[0]}
              y={y + part.at[1]}
              z={part.at[2]}
              w={part.size[0]}
              d={part.size[1]}
              h={part.size[2]}
              color={`var(--sh-${part.color})`}
            />
          ))}
        </>
      ),
    }];
  });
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
    const run = room.h * 0.32;
    for (const [key, start] of [['w1', room.y], ['w2', room.y + room.h - run]]) add(key, room.x, start, THIN, run);
  }
  if (room.y > northEdge) {
    const run = room.w * 0.32;
    for (const [key, start] of [['n1', room.x], ['n2', room.x + room.w - run]]) add(key, start, room.y, run, THIN);
  }
  return walls;
}

function OuterWalls({ room, west, north }) {
  const { x, y, w, h } = room;
  const right = x + w;
  const front = y + h;
  const color = room.lit ? 'var(--sh-wall-lit)' : 'var(--sh-wall)';
  return (
    <>
      {west && <Face fill={shade(color, 90)} corners={[[x, y, 0], [x, front, 0], [x, front, WALL], [x, y, WALL]]} />}
      {north && (
        <>
          <Face fill={color} corners={[[x, y, 0], [right, y, 0], [right, y, WALL], [x, y, WALL]]} />
          <Face
            fill="var(--sh-sky)"
            stroke="var(--sh-white)"
            strokeWidth="3"
            corners={[[x + w * 0.35, y, 0.85], [x + w * 0.8, y, 0.85], [x + w * 0.8, y, 1.7], [x + w * 0.35, y, 1.7]]}
          />
        </>
      )}
    </>
  );
}

const floorOf = ({ x, y, w, h }) => [[x, y, 0], [x + w, y, 0], [x + w, y + h, 0], [x, y + h, 0]];

export default function ApartmentView({ rooms: source, selectedId, onSelect }) {
  if (!source.length) return null;
  const rooms = closeGaps(source).map((room) => ({ ...room, x: room.x * 0.1, y: room.y * 0.08, w: room.w * 0.1, h: room.h * 0.08 }));
  const westEdge = Math.min(...rooms.map((room) => room.x));
  const northEdge = Math.min(...rooms.map((room) => room.y));

  const items = rooms.flatMap((room) => [...furnish(room), ...innerWalls(room, westEdge, northEdge)]);
  for (const room of rooms) {
    for (const device of room.devices) {
      const standing = /lamp|nightstand|office light/i.test(device.name) && ['light', 'plug'].includes(device.category);
      if (!standing) continue;
      const x = Math.min(room.x + room.w - 0.3, Math.max(room.x + 0.3, device.x_pct * 0.1));
      const y = Math.min(room.y + room.h - 0.3, Math.max(room.y + 0.3, device.y_pct * 0.08));
      items.push({ key: device.entity_id, depth: x + y + 0.4, node: <Lamp x={x} y={y} h={1.5} on={device.state === 'on'} /> });
    }
  }
  items.sort((a, b) => a.depth - b.depth);

  const corners = rooms.flatMap((room) => [
    project(room.x, room.y, WALL), project(room.x + room.w, room.y, WALL),
    project(room.x, room.y + room.h, WALL), project(room.x + room.w, room.y + room.h, -0.5),
  ]);
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const left = Math.min(...xs) - 12;
  const top = Math.min(...ys) - 8;
  const viewBox = [left, top, Math.max(...xs) + 12 - left, Math.max(...ys) + 12 - top].map(Math.round).join(' ');

  return (
    <svg className="sh-apartment" viewBox={viewBox} role="group" aria-label="Apartment rooms">
      <defs>
        <radialGradient id="sh-glow">
          <stop stopColor="#ffd98a" stopOpacity=".75" />
          <stop offset="1" stopColor="#ffd98a" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g aria-hidden="true">
        {rooms.map((room) => {
          const right = room.x + room.w;
          const front = room.y + room.h;
          return (
            <React.Fragment key={room.id}>
              <Face fill="var(--sh-slab)" corners={[[room.x, front, 0], [right, front, 0], [right, front, -0.35], [room.x, front, -0.35]]} />
              <Face fill={shade('var(--sh-slab)', 82)} corners={[[right, room.y, 0], [right, front, 0], [right, front, -0.35], [right, room.y, -0.35]]} />
            </React.Fragment>
          );
        })}
        {rooms.map((room) => (
          <Face
            key={room.id}
            className="sh-floor"
            fill={room.wet ? 'var(--sh-floor-wet)' : room.lit ? 'var(--sh-floor-lit)' : 'var(--sh-floor)'}
            corners={floorOf(room)}
          />
        ))}
        {rooms.map((room) => (
          <OuterWalls key={room.id} room={room} west={room.x === westEdge} north={room.y === northEdge} />
        ))}
        {items.map(({ key, node }) => <React.Fragment key={key}>{node}</React.Fragment>)}
      </g>
      {rooms.map((room) => {
        const [cx, cy] = project(room.x + room.w / 2, room.y + room.h * 0.78);
        const width = room.name.length * 15 + 58;
        const select = () => onSelect(room.id);
        return (
          <g
            key={room.id}
            className="sh-room"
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
            <g className="sh-room-label">
              <rect x={cx - width / 2} y={cy - 26} width={width} height="52" rx="26" />
              <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central">{room.name}</text>
            </g>
          </g>
        );
      })}
    </svg>
  );
}
