import React from 'react';

const INK = '#3B2A25';

function Eyes({x, y, gap, r = 5}) {
  const pair = [x - gap, x + gap];
  return (
    <>
      <g className="km-eyes-open">
        {pair.map((cx) => <g key={cx}><circle cx={cx} cy={y} r={r} fill={INK} /><circle cx={cx + r * 0.3} cy={y - r * 0.35} r={r * 0.34} fill="#fff" /></g>)}
      </g>
      <g className="km-eyes-shut" fill="none" stroke={INK} strokeWidth="2.6" strokeLinecap="round">
        {pair.map((cx) => <path key={cx} d={`M${cx - r} ${y}q${r} ${r} ${r * 2} 0`} />)}
      </g>
    </>
  );
}

function Cheeks({x, y, gap, fill = '#F39C94'}) {
  return [x - gap, x + gap].map((cx) => <ellipse key={cx} cx={cx} cy={y} rx="6" ry="4" fill={fill} opacity="0.6" />);
}

const HEADS = {
  cow: () => <>
    <path d="M27 26q-10-6-8-17 9 3 16 12zM73 26q10-6 8-17-9 3-16 12z" fill="#EBCB95" />
    <path d="M24 36Q6 24 2 36q2 14 24 11zM76 36q18-12 22 0-2 14-24 11z" fill="#8A5A44" />
    <path d="M21 37q-9-5-12 0 3 6 13 5zM79 37q9-5 12 0-3 6-13 5z" fill="#F6B7AD" />
    <rect x="22" y="16" width="56" height="68" rx="27" fill="#FFF8EB" />
    <path d="M50 16h1q27 0 27 28v7q-22 3-25-13-2-12-3-22z" fill="#8A5A44" />
    <ellipse cx="50" cy="70" rx="31" ry="20" fill="#F6B7AD" />
    <ellipse cx="39" cy="66" rx="4" ry="5" fill="#B5645C" /><ellipse cx="61" cy="66" rx="4" ry="5" fill="#B5645C" />
    <path d="M41 79q9 7 18 0" fill="none" stroke="#B5645C" strokeWidth="3" strokeLinecap="round" />
    <Eyes x={50} y={42} gap={14} />
  </>,
  pig: () => <>
    <path d="M20 34Q14 12 22 8q14 4 22 16zM80 34q6-22-2-26-14 4-22 16z" fill="#E98B92" />
    <circle cx="50" cy="52" r="36" fill="#F7AEB2" />
    <Cheeks x={50} y={64} gap={25} fill="#EE7F88" />
    <ellipse cx="50" cy="60" rx="17" ry="12" fill="#EC8D95" />
    <ellipse cx="44" cy="60" rx="3.2" ry="4.8" fill="#A9505B" /><ellipse cx="56" cy="60" rx="3.2" ry="4.8" fill="#A9505B" />
    <path d="M42 77q8 6 16 0" fill="none" stroke="#A9505B" strokeWidth="3" strokeLinecap="round" />
    <Eyes x={50} y={42} gap={16} />
  </>,
  bear: () => <>
    <circle cx="22" cy="24" r="14" fill="#A56F45" /><circle cx="78" cy="24" r="14" fill="#A56F45" />
    <circle cx="22" cy="24" r="7" fill="#E3B587" /><circle cx="78" cy="24" r="7" fill="#E3B587" />
    <circle cx="50" cy="52" r="37" fill="#A56F45" />
    <ellipse cx="50" cy="66" rx="19" ry="15" fill="#EBC79C" />
    <ellipse cx="50" cy="58" rx="7" ry="5" fill={INK} />
    <path d="M50 63v5m-8 0q8 9 16 0" fill="none" stroke={INK} strokeWidth="3" strokeLinecap="round" />
    <Cheeks x={50} y={60} gap={27} />
    <Eyes x={50} y={44} gap={15} />
  </>,
  cat: () => <>
    <path d="M16 46 16 8q14 2 26 16zM84 46 84 8q-14 2-26 16z" fill="#7F8794" />
    <path d="M22 26 21 16q7 2 13 8zM78 26l1-10q-7 2-13 8z" fill="#F6B7AD" />
    <ellipse cx="50" cy="53" rx="37" ry="33" fill="#949CA9" />
    <path d="M50 20v13M39 22l3 10M61 22l-3 10" stroke="#697180" strokeWidth="5" strokeLinecap="round" />
    <ellipse cx="50" cy="66" rx="16" ry="11" fill="#F2F0EC" />
    <path d="M45 58h10l-5 6z" fill="#E98B92" stroke="#E98B92" strokeWidth="2" strokeLinejoin="round" />
    <path d="M41 68q5 5 9 0 4 5 9 0" fill="none" stroke={INK} strokeWidth="2.6" strokeLinecap="round" />
    <path d="M24 60 8 57M24 66 9 70M76 60l16-3M76 66l15 4" stroke="#697180" strokeWidth="2" strokeLinecap="round" />
    <g fill="none" stroke={INK} strokeWidth="2.8" strokeLinecap="round"><path d="M29 48q6 6 12 0M59 48q6 6 12 0" /></g>
  </>,
  bunny: () => <>
    <ellipse cx="34" cy="14" rx="11" ry="29" fill="#EDE4DA" transform="rotate(-8 34 14)" /><ellipse cx="66" cy="14" rx="11" ry="29" fill="#EDE4DA" transform="rotate(8 66 14)" />
    <ellipse cx="34" cy="15" rx="5" ry="20" fill="#F6B7AD" transform="rotate(-8 34 15)" /><ellipse cx="66" cy="15" rx="5" ry="20" fill="#F6B7AD" transform="rotate(8 66 15)" />
    <circle cx="50" cy="58" r="33" fill="#EDE4DA" /><Cheeks x={50} y={66} gap={21} /><Eyes x={50} y={52} gap={13} />
    <path d="M45 62h10l-5 6z" fill="#E98B92" stroke="#E98B92" strokeWidth="2" strokeLinejoin="round" /><path d="M41 72q5 5 9-1 4 6 9 1" fill="none" stroke={INK} strokeWidth="2.6" strokeLinecap="round" />
  </>,
};

function Head({kind, x, y, size, className}) {
  const Shape = HEADS[kind];
  return <g transform={`translate(${x} ${y}) scale(${size / 100})`}><g className={className}><Shape /></g></g>;
}

function Egg({x, y, size, fill, spots, turn = 0}) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${turn}) scale(${size / 100})`}>
      <path d="M0-62c30 0 48 40 48 68a48 48 0 0 1-96 0c0-28 18-68 48-68z" fill={fill} />
      <g fill={spots}><circle cx="-20" cy="-14" r="11" /><circle cx="18" cy="-26" r="8" /><circle cx="22" cy="14" r="13" /><circle cx="-14" cy="26" r="9" /></g>
      <ellipse cx="-24" cy="-32" rx="7" ry="13" fill="#fff" opacity="0.55" transform="rotate(24 -24 -32)" />
    </g>
  );
}

function Nest() {
  return <>
    <ellipse cx="150" cy="246" rx="132" ry="12" fill="#2F5B33" opacity="0.18" />
    <Egg x={74} y={138} size={82} fill="#8FD0F2" spots="#5BA9DA" turn={-14} />
    <Egg x={228} y={140} size={82} fill="#F9C2D4" spots="#EC8DAE" turn={14} />
    <g className="km-bob">
      <path d="M94 118q0-68 56-68t56 68v60H94z" fill="#7CC77F" />
      <path d="M128 56q-4-26 8-32 8 12 6 28zM150 52q-2-30 10-36 8 16 4 36zM172 58q4-22 16-26 4 16-4 32z" fill="#F5A83F" />
      <ellipse cx="150" cy="122" rx="32" ry="20" fill="#C9ECB9" /><path d="M136 120q14 12 28 0" fill="none" stroke={INK} strokeWidth="3.4" strokeLinecap="round" />
      <Cheeks x={150} y={112} gap={40} /><Eyes x={150} y={94} gap={21} r={8} />
    </g>
    <path d="M88 150l14-22 14 18 17-22 17 20 17-20 17 22 14-18 14 22q6 62-62 62t-62-62z" fill="#FFF3DF" />
    <g fill="#F5BE41"><circle cx="118" cy="172" r="9" /><circle cx="160" cy="164" r="8" /><circle cx="190" cy="178" r="9" /></g>
    <path d="M22 176q128 38 256 0-4 66-60 68H82q-56-2-60-68z" fill="#C98F4E" />
    <g fill="none" strokeWidth="6" strokeLinecap="round"><path d="M34 196q60 30 116 20t116-26M44 220q70 18 120 6t88-20" stroke="#A9713A" /><path d="M20 180 6 168M276 180l16-14M62 204 40 214M240 206l24 8M120 232l-18 8M180 230l20 8" stroke="#E0AE6B" /></g>
  </>;
}

function Powders() {
  return <>
    <ellipse cx="150" cy="246" rx="132" ry="12" fill="#2F5B33" opacity="0.18" />
    <g fill="none" strokeWidth="13">{['#EE6C5E', '#F5BE41', '#73B85C', '#4FA9D8'].map((stroke, i) => <path key={stroke} d={`M${22 + i * 13} 176a${100 - i * 13} ${108 - i * 13} 0 0 1 ${200 - i * 26} 0`} stroke={stroke} />)}</g>
    <path d="M112 196 168 84h44l58 112z" fill="#7B6A78" />
    <path d="M164 88h52l-6 22q-8 12-15-2-6 24-16 4-6 10-11-3z" fill="#F26B2E" />
    <g className="km-lava" fill="#F5BE41"><circle cx="190" cy="62" r="11" /><circle cx="164" cy="48" r="8" fill="#F26B2E" /><circle cx="220" cy="46" r="8" fill="#EE6C5E" /><circle cx="150" cy="76" r="6" /><circle cx="234" cy="74" r="6" /></g>
    <path d="M36 160q26-16 56 0t60 0 58 0 54 0v62H36z" fill="#58B7E0" />
    <path d="M36 190q34-34 70-22t66 14 92-12v52H36z" fill="#F2CF7E" />
    <g className="km-peek"><path d="M54 190q0-26 22-26t22 26z" fill="#73B85C" /><Eyes x={76} y={180} gap={9} r={4} /></g>
    <path d="M16 186h268l-14 48q-4 12-18 12H48q-14 0-18-12z" fill="#EE8A35" /><rect x="8" y="176" width="284" height="20" rx="10" fill="#F5A85C" />
    <path d="M124 216q26 20 52 0" fill="none" stroke={INK} strokeWidth="4.5" strokeLinecap="round" /><Eyes x={150} y={208} gap={36} r={7} />
  </>;
}

function Kitchen() {
  return <>
    <ellipse cx="150" cy="246" rx="132" ry="12" fill="#2F5B33" opacity="0.18" />
    <rect x="130" y="8" width="40" height="50" rx="6" fill="#C9453C" /><rect x="122" y="2" width="56" height="16" rx="8" fill="#F2B84B" />
    <path d="M62 202V130a88 88 0 0 1 176 0v72z" fill="#E2574C" /><path d="M84 112q10-34 42-46" fill="none" stroke="#fff" strokeWidth="9" strokeLinecap="round" opacity="0.4" />
    <Eyes x={150} y={98} gap={34} r={10} /><Cheeks x={150} y={118} gap={58} fill="#FFB3AA" />
    <path d="M98 202v-26a52 44 0 0 1 104 0v26z" fill="#6B2B22" /><path className="km-fire" d="M112 202q0-30 16-40 4 16 14 10 4-22 18-28 0 20 12 24 14 8 16 34z" fill="#F5A83F" /><path className="km-fire" d="M128 202q2-18 14-24 8 10 16 2 12 8 12 22z" fill="#FFE27A" />
    <path d="M98 202v-26a52 44 0 0 1 104 0v26" fill="none" stroke="#F2B84B" strokeWidth="13" strokeLinecap="round" />
    <rect x="20" y="194" width="260" height="20" rx="10" fill="#FFF8EB" /><path d="M32 214h236v24q0 8-8 8H40q-8 0-8-8z" fill="#D9A05B" />
    <g className="km-apple"><path d="M58 196q-26 0-26-24 2-18 17-18 5 0 9 3 4-3 9-3 15 0 17 18 0 24-26 24z" fill="#E2473C" /><path d="M58 156q0-9 5-13" stroke="#7A4A2D" strokeWidth="4" strokeLinecap="round" fill="none" /><path d="M62 149q8-9 16-3-6 9-16 3z" fill="#6DAE4F" /></g>
    <g className="km-munch"><path d="M216 196v-26h54v26z" fill="#E8B878" /><path d="M210 172q0-12 14-12h38q14 0 14 12 0 7-9 7t-11 7-13 0-13 0-11-7-9-7z" fill="#FFF3DF" /><circle cx="243" cy="152" r="9" fill="#E2473C" /></g>
  </>;
}

function House() {
  return <>
    <ellipse cx="150" cy="248" rx="138" ry="12" fill="#2F5B33" opacity="0.18" />
    <rect x="206" y="34" width="28" height="52" rx="4" fill="#B5654A" /><rect x="201" y="28" width="38" height="13" rx="5" fill="#8F4A35" />
    <rect x="42" y="106" width="216" height="140" rx="8" fill="#8FA9DE" />
    <path d="M42 214h216v24q0 8-8 8H50q-8 0-8-8z" fill="#7690C9" />
    <path d="M22 118 138 26q12-9 24 0l116 92q8 10-6 10H28q-14 0-6-10z" fill="#4A4C8C" />
    <path d="M62 98h176M92 74h116M122 50h56" stroke="#3D3E78" strokeWidth="5" strokeLinecap="round" opacity="0.7" />
    <path d="M158 60a16 16 0 1 1-14 28 19 19 0 0 0 14-28z" fill="#F9DC7C" />
    <rect x="70" y="128" width="160" height="96" rx="12" fill="#FFF3DF" />
    <clipPath id="km-house-window"><rect x="79" y="137" width="142" height="78" rx="6" /></clipPath>
    <g clipPath="url(#km-house-window)">
      <rect className="km-window" x="79" y="137" width="142" height="78" />
      <rect x="104" y="150" width="92" height="70" rx="18" fill="#9B6544" />
      <ellipse cx="150" cy="186" rx="42" ry="22" fill="#fff" />
      <g className="km-breathe"><Head kind="bear" x={118} y={147} size={64} /></g>
      <path className="km-breathe" d="M79 215v-10q34-12 71-9 38-3 71 9v10z" fill="#D86A72" />
    </g>
    <path d="M70 128q18 34 4 60V134zM230 128q-18 34-4 60V134z" fill="#F2B84B" />
    <rect x="60" y="218" width="180" height="11" rx="5" fill="#FFF3DF" />
    <g className="km-zzz" fill="#fff" stroke="#4A4C8C" strokeWidth="6" strokeLinejoin="round" paintOrder="stroke" fontFamily="inherit" fontWeight="900">
      <text x="196" y="146" fontSize="24">z</text><text x="216" y="124" fontSize="32">z</text><text x="242" y="98" fontSize="42">z</text>
    </g>
  </>;
}

export const POKEMON = 'pokemon-gen1';

export const PLACES = {
  'dino-eggs': {Art: Nest, spot: 'nest', sound: 'pop', toy: 'Nest'},
  'element-sandbox': {Art: Powders, spot: 'sand', sound: 'splash', toy: 'Sandbox'},
  'pizza-oven': {Art: Kitchen, spot: 'oven', sound: 'bear', toy: 'Oven'},
  'bear-house': {Art: House, spot: 'house', sound: 'bear', toy: 'Sleepy house'},
};

function Ball({x, y, r, fill}) {
  return <><circle cx={x} cy={y} r={r} fill={fill} /><ellipse cx={x - r * 0.35} cy={y - r * 0.4} rx={r * 0.26} ry={r * 0.18} fill="#fff" opacity="0.75" /></>;
}

function Jar({x, layers}) {
  return <g transform={`translate(${x} 22)`}>
    <rect x="0" y="6" width="34" height="68" rx="9" fill="#fff" opacity="0.75" />
    {layers.map((fill, i) => <rect key={fill} x="4" y={53 - i * 17} width="26" height="17" rx={i ? 0 : 5} fill={fill} />)}
    <rect x="-3" y="2" width="40" height="8" rx="4" fill="#fff" />
  </g>;
}

function Star({x, y, size, fill = '#F7CB45'}) {
  return <path transform={`translate(${x} ${y}) scale(${size / 40})`} d="M0-20 6-7l14 2L10 5l3 14L0 12l-13 7 3-14-10-10 14-2z" fill={fill} stroke={fill} strokeWidth="3" strokeLinejoin="round" />;
}

function Wheel({x, y, r}) {
  return <><circle cx={x} cy={y} r={r} fill="#4B3A33" /><circle cx={x} cy={y} r={r * 0.48} fill="#F2D9A8" /></>;
}

function Fish({x, y, fill, fin, turn = 0}) {
  return <g transform={`translate(${x} ${y}) rotate(${turn})`}><path d="M32 0 56-15q4 15 0 30z" fill={fin} /><ellipse rx="40" ry="16" fill={fill} /><path d="M2-15q10 15 0 30" fill="none" stroke={fin} strokeWidth="5" /><circle cx="-23" cy="-4" r="4.6" fill={INK} /><path d="M-34 5q5 4 9 0" fill="none" stroke={INK} strokeWidth="2.6" strokeLinecap="round" /></g>;
}

function Duckling({x, y, size}) {
  return <g transform={`translate(${x} ${y}) scale(${size / 100})`}>
    <path d="M12 56Q8 44 20 46q16 6 26 0Q36 8 66 8q28 2 23 32 11 44-27 48H40Q14 84 12 56z" fill="#F7CB45" /><path d="M86 30l22 9-22 10z" fill="#EF8A3C" /><circle cx="72" cy="32" r="5.6" fill={INK} />
    <path d="M34 62q18 16 34 0" fill="none" stroke="#DDA92A" strokeWidth="6" strokeLinecap="round" /><path d="M46 88v9M62 88v9" stroke="#EF8A3C" strokeWidth="6" strokeLinecap="round" />
  </g>;
}

function Suds({at}) {
  return at.map(([x, y, r]) => <g key={`${x}-${y}`}><circle cx={x} cy={y} r={r} fill="#fff" /><circle cx={x - r * 0.3} cy={y - r * 0.3} r={r * 0.28} fill="#CDEBF5" /></g>);
}

const TOYS = {
  'bubble-meadow': () => <><Ball x={42} y={72} r={23} fill="#EE6C5E" /><Ball x={88} y={72} r={23} fill="#F5BE41" /><Ball x={134} y={72} r={23} fill="#4FA9D8" /><Ball x={65} y={33} r={23} fill="#73B85C" /><Ball x={111} y={33} r={23} fill="#A77BCB" /></>,
  'orchard-drop': () => <>
    <ellipse cx="60" cy="66" rx="38" ry="30" fill="#EE8A35" /><ellipse cx="60" cy="66" rx="16" ry="30" fill="#F7A552" /><path d="M58 38q0-12 9-15" stroke="#5F8B3F" strokeWidth="7" strokeLinecap="round" fill="none" />
    <path d="M120 96q-27 0-27-24 1-15 13-24 3-22 14-22t14 22q12 9 13 24 0 24-27 24z" fill="#B7CF52" /><path d="M120 27q0-9 6-13" stroke="#7A4A2D" strokeWidth="5" strokeLinecap="round" fill="none" />
    <Ball x={96} y={22} r={13} fill="#D8455B" />
  </>,
  'pebble-swap': () => <>{[['#EE6C5E', 40, 72], ['#4FA9D8', 88, 72], ['#F5BE41', 136, 72], ['#73B85C', 64, 28], ['#EE6C5E', 112, 28]].map(([fill, x, y], i) => <g key={i}><rect x={x - 21} y={y - 19} width="42" height="40" rx="15" fill={fill} /><path d={`M${x - 11} ${y - 7}q3-6 11-6`} stroke="#fff" strokeWidth="5" strokeLinecap="round" fill="none" opacity="0.7" /></g>)}</>,
  'color-pour': () => <><Jar x={22} layers={['#4FA9D8', '#EE6C5E', '#F5BE41']} /><Jar x={71} layers={['#73B85C', '#4FA9D8']} /><Jar x={120} layers={['#EE6C5E', '#F5BE41', '#73B85C']} /></>,
  'woodblock-shapes': () => <><rect x="38" y="56" width="42" height="40" rx="5" fill="#4FA9D8" /><rect x="84" y="56" width="56" height="40" rx="5" fill="#F5BE41" /><path d="M99 96V78a13 13 0 0 1 26 0v18z" fill="#8C5B3A" /><path d="M32 52 89 8l57 44z" fill="#EE6C5E" stroke="#EE6C5E" strokeWidth="6" strokeLinejoin="round" /><circle cx="59" cy="75" r="10" fill="#FFF3DF" /></>,
  'hill-bike': () => <>
    <g className="km-wheel"><circle cx="48" cy="70" r="24" fill="none" stroke="#4B3A33" strokeWidth="8" /><path d="M48 48v44M26 70h44" stroke="#C9B79E" strokeWidth="3" /></g>
    <g className="km-wheel"><circle cx="128" cy="70" r="24" fill="none" stroke="#4B3A33" strokeWidth="8" /><path d="M128 48v44M106 70h44" stroke="#C9B79E" strokeWidth="3" /></g>
    <path d="M48 70 68 36h42L82 70zM68 36l14 34M110 36l18 34M110 36l-4-16h16" fill="none" stroke="#EE6C5E" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round" /><path d="M56 28h24" stroke="#8C5B3A" strokeWidth="10" strokeLinecap="round" />
  </>,
  'animal-band': () => <>
    <path d="M44 38v44q0 14 44 14t44-14V38z" fill="#E2574A" /><path d="M46 44l15 46 15-42 12 46 12-46 15 42 15-46" fill="none" stroke="#F7CB45" strokeWidth="5" strokeLinejoin="round" />
    <ellipse cx="88" cy="38" rx="46" ry="15" fill="#F2B84B" /><ellipse cx="88" cy="36" rx="39" ry="11" fill="#FFF8EB" />
    <path d="M78 34 34 8M100 33 142 6" stroke="#8C5B3A" strokeWidth="7" strokeLinecap="round" /><circle cx="80" cy="34" r="7" fill="#C9823F" /><circle cx="98" cy="33" r="7" fill="#C9823F" />
  </>,
  'animal-walk': () => <g fill="#A56F45">
    <path d="M88 42q18 0 30 22 12 24-8 30-11 2-22-3-11 5-22 3-20-6-8-30 12-22 30-22z" /><ellipse cx="42" cy="44" rx="13" ry="17" transform="rotate(-24 42 44)" /><ellipse cx="70" cy="20" rx="14" ry="19" transform="rotate(-7 70 20)" /><ellipse cx="106" cy="20" rx="14" ry="19" transform="rotate(7 106 20)" /><ellipse cx="134" cy="44" rx="13" ry="17" transform="rotate(24 134 44)" />
    <path d="M88 56q11 0 18 13 6 13-6 15-6 0-12-3-6 3-12 3-12-2-6-15 7-13 18-13z" fill="#EBC79C" />
  </g>,
  'balloon-parade': () => <>
    <path d="M44 58q4 20 38 38M88 70q3 16-2 26M134 54q-4 24-42 42" fill="none" stroke="#8C5B3A" strokeWidth="3.5" strokeLinecap="round" />
    <Ball x={40} y={36} r={24} fill="#4FA9D8" /><Ball x={136} y={34} r={24} fill="#F5BE41" />
    <path d="M88 74Q46 48 52 22 60 0 80 8q6 3 8 9 2-6 8-9 20-8 28 14 6 26-36 52z" fill="#E4503F" /><path d="M64 20q3-7 11-6" fill="none" stroke="#fff" strokeWidth="6" strokeLinecap="round" opacity="0.8" /><Eyes x={88} y={34} gap={13} r={4.4} /><path d="M80 46q8 7 16 0" fill="none" stroke={INK} strokeWidth="3" strokeLinecap="round" />
  </>,
  'bear-house': () => <>
    <path d="M40 42h96v54H40z" fill="#F7D79A" /><path d="M30 46 88 4l58 42z" fill="#8A7CC4" stroke="#8A7CC4" strokeWidth="7" strokeLinejoin="round" />
    <rect x="57" y="40" width="62" height="56" rx="10" fill="#6B4034" /><Head kind="bear" x={60} y={41} size={56} />
  </>,
  'big-dig': () => <>
    <path d="M66 48 104 10l40 26" fill="none" stroke="#E5A520" strokeWidth="13" strokeLinecap="round" strokeLinejoin="round" /><path d="M130 36h30q-1 30-18 30-14-2-18-16z" fill="#7B6A78" /><path d="M132 64l-3 9M143 67v9M153 62l3 8" stroke="#7B6A78" strokeWidth="6" strokeLinecap="round" />
    <path d="M22 30q0-8 8-8h28q6 0 8 6l10 26v20H22z" fill="#F7C331" /><path d="M32 32h22l8 20H32z" fill="#CDEBF5" /><rect x="12" y="72" width="82" height="24" rx="12" fill="#4B3A33" /><circle cx="26" cy="84" r="6" fill="#F2D9A8" /><circle cx="53" cy="84" r="6" fill="#F2D9A8" /><circle cx="80" cy="84" r="6" fill="#F2D9A8" />
  </>,
  'brush-brush': () => <>
    <path d="M30 24q4-20 24-14 9 4 18 0 21-6 25 14 2 14-5 29-4 38-13 38-9-1-9-22-1-8-7-8t-7 8q0 21-9 22-9 0-13-38-6-15-4-29z" fill="#fff" stroke="#CFE0EA" strokeWidth="3" /><Eyes x={63} y={33} gap={14} r={5} /><path d="M54 45q9 9 18 0" fill="none" stroke={INK} strokeWidth="3.4" strokeLinecap="round" />
    <g transform="rotate(38 128 50)"><rect x="121" y="4" width="14" height="96" rx="7" fill="#E2574A" /><path d="M107 6h15v32h-15z" fill="#8FD3F0" /><path d="M107 14h15M107 22h15M107 30h15" stroke="#fff" strokeWidth="2.5" /></g><Suds at={[[106, 36, 11], [92, 22, 8], [112, 54, 7]]} />
  </>,
  'bus-ride': () => <>
    <path d="M20 26q0-14 14-14h112q12 0 14 14l3 56H20z" fill="#F5A83F" /><path d="M20 58h142v10H20z" fill="#FFF3DF" />
    {[30, 66, 102].map((x) => <rect key={x} x={x} y="20" width="31" height="32" rx="6" fill="#CDEBF5" />)}<path d="M139 20h9q5 0 6 6l3 26h-18z" fill="#CDEBF5" />
    <Head kind="pig" x={31} y={23} size={29} /><Head kind="cow" x={67} y={23} size={29} /><Head kind="cat" x={103} y={23} size={29} /><Wheel x={52} y={81} r={15} /><Wheel x={128} y={81} r={15} />
  </>,
  'cake-party': () => <>
    <path d="M66 26V12M88 26V10M110 26V12" stroke="#4FA9D8" strokeWidth="7" strokeLinecap="round" />{[[66, 5], [88, 3], [110, 5]].map(([x, y]) => <path key={x} d={`M${x} ${y - 7}q8 9 0 14-8-5 0-14z`} fill="#F5A83F" />)}
    <rect x="50" y="24" width="76" height="34" rx="9" fill="#F292B4" /><path d="M50 36q10 14 19 0 10 14 19 0 10 14 19 0 10 14 19 0V30q0-6-7-6H57q-7 0-7 6z" fill="#FFF8EB" />
    <rect x="32" y="54" width="112" height="38" rx="9" fill="#8A5A44" /><path d="M32 66q11 15 22 0 11 15 23 0 11 15 22 0 11 15 23 0 11 15 22 0v-5q0-7-8-7H40q-8 0-8 7z" fill="#F292B4" /><ellipse cx="88" cy="93" rx="70" ry="5" fill="#fff" />
  </>,
  'car-wash': () => <>
    <path d="M18 78V60q0-9 10-11l20-5 16-20q4-5 11-5h30q8 0 13 6l16 20 16 5q9 3 9 12v16z" fill="#4FA9D8" /><path d="M59 44l12-15q2-3 6-3h7v18zM91 26h14q4 0 7 4l12 14H91z" fill="#E3F5FB" /><circle cx="152" cy="60" r="5" fill="#F7D154" />
    <Wheel x={50} y={80} r={16} /><Wheel x={126} y={80} r={16} /><Suds at={[[62, 22, 12], [80, 13, 15], [101, 14, 13], [118, 24, 10], [30, 46, 10], [146, 42, 9]]} />
  </>,
  'choo-choo': () => <>
    <g fill="#fff"><circle cx="122" cy="10" r="9" /><circle cx="104" cy="4" r="7" /></g><path d="M118 42V22h17v20z" fill="#4B3A33" /><rect x="112" y="16" width="29" height="9" rx="4.5" fill="#F2B84B" />
    <rect x="60" y="38" width="96" height="40" rx="18" fill="#5FA352" /><circle cx="142" cy="58" r="17" fill="#FFF3DF" /><Eyes x={143} y={55} gap={6} r={3.4} /><path d="M137 63q6 5 11 0" fill="none" stroke={INK} strokeWidth="2.6" strokeLinecap="round" /><path d="M92 38h9v40h-9z" fill="#F2B84B" />
    <path d="M24 16h48v64H24z" fill="#4E8B47" /><rect x="16" y="8" width="64" height="12" rx="6" fill="#E2574A" /><rect x="33" y="27" width="30" height="24" rx="5" fill="#CDEBF5" /><path d="M20 74h136l10 14h-16l-6-6H20z" fill="#E2574A" /><Wheel x={44} y={79} r={17} /><Wheel x={92} y={84} r={12} /><Wheel x={124} y={84} r={12} />
  </>,
  'dino-eggs': () => <>
    <path d="M62 26l6-15 9 11 11-15 11 15 9-11 6 15z" fill="#F5A83F" stroke="#F5A83F" strokeWidth="4" strokeLinejoin="round" /><circle cx="88" cy="44" r="29" fill="#7FC45F" /><Eyes x={88} y={36} gap={13} r={5.4} /><path d="M78 48q10 8 20 0" fill="none" stroke="#3F7231" strokeWidth="3.4" strokeLinecap="round" /><Cheeks x={88} y={46} gap={20} />
    <path d="M44 58l12-9 11 10 11-10 10 10 11-10 10 10 11-10 12 9q2 38-44 38T44 58z" fill="#FFF3DF" /><g fill="#F0A78A"><circle cx="62" cy="75" r="7" /><circle cx="90" cy="81" r="8" /><circle cx="114" cy="71" r="6" /></g>
  </>,
  'duckling-dash': () => <><Duckling x={66} y={-4} size={100} /><Duckling x={25} y={43} size={54} /><Duckling x={-11} y={51} size={46} /></>,
  'fire-truck': () => <>
    <path d="M18 12h84M18 28h84M32 12v16M54 12v16M76 12v16" stroke="#F2D9A8" strokeWidth="7" strokeLinecap="round" /><path d="M14 36h90v44H14z" fill="#E2574A" /><path d="M104 18h28q8 0 11 7l15 32v23h-54z" fill="#E2574A" />
    <path d="M114 29h16q4 0 5 3l10 24h-31z" fill="#CDEBF5" /><path d="M14 56h90v10H14z" fill="#FFF3DF" /><rect x="112" y="5" width="20" height="14" rx="6" fill="#4FA9D8" /><rect x="8" y="74" width="156" height="10" rx="5" fill="#B64E57" /><Wheel x={46} y={80} r={16} /><Wheel x={128} y={80} r={16} />
  </>,
  'fish-stack': () => <><Fish x={82} y={80} fill="#F28C3A" fin="#D46E20" /><Fish x={92} y={49} fill="#4FA9D8" fin="#3787B4" turn={-5} /><Fish x={80} y={18} fill="#F5BE41" fin="#D99B1E" turn={5} /></>,
  'fluff-salon': () => <>
    <g fill="#fff"><circle cx="46" cy="38" r="22" /><circle cx="70" cy="20" r="21" /><circle cx="98" cy="22" r="20" /><circle cx="116" cy="42" r="20" /><circle cx="112" cy="70" r="20" /><circle cx="50" cy="70" r="21" /><circle cx="80" cy="50" r="34" /></g><path d="M44 48q-15-4-17 7 5 9 18 4zM116 48q15-4 17 7-5 9-18 4z" fill="#6E5A52" />
    <path d="M56 46q0-14 24-14t24 14q2 42-24 46-26-4-24-46z" fill="#6E5A52" /><g fill="#fff"><circle cx="71" cy="54" r="7" /><circle cx="90" cy="54" r="7" /></g><circle cx="72" cy="55" r="4" fill={INK} /><circle cx="89" cy="55" r="4" fill={INK} /><path d="M73 74q7 6 14 0" fill="none" stroke="#F6B7AD" strokeWidth="3.4" strokeLinecap="round" />
    <g transform="translate(148 40)"><path d="M-9-36 7 14M9-36-7 14" stroke="#AEBBC6" strokeWidth="7" strokeLinecap="round" /><g fill="none" stroke="#E2574A" strokeWidth="6"><circle cx="-10" cy="24" r="9" /><circle cx="10" cy="24" r="9" /></g></g>
  </>,
  'giant-garden': () => <>
    <path d="M50 40h54l5 50q0 6-6 6H51q-6 0-6-6z" fill="#4FA9B8" /><path d="M54 40q0-28 23-28t23 28" fill="none" stroke="#3B8896" strokeWidth="8" /><path d="M48 60q-30 2-28 18t28 6" fill="none" stroke="#3B8896" strokeWidth="8" /><path d="M104 82l32-46" stroke="#4FA9B8" strokeWidth="13" /><path d="M126 28l24 17" stroke="#3B8896" strokeWidth="11" strokeLinecap="round" />
    <g fill="#5AAEE0"><path d="M146 52q8 12 0 15-8-3 0-15zM162 54q8 12 0 15-8-3 0-15z" /></g><path d="M153 96V80" stroke="#4E8B47" strokeWidth="5" strokeLinecap="round" /><path d="M153 84q-16 2-18-12 15-1 18 12zM153 84q15 0 17-10-14-2-17 10z" fill="#73B85C" />
  </>,
  'gobble-town': () => <>
    <ellipse cx="88" cy="64" rx="70" ry="32" fill="#8A7CC4" /><ellipse cx="88" cy="67" rx="57" ry="24" fill="#3A2A5C" />
    <g transform="translate(62 40) rotate(-14)"><path d="M22 44q-24 0-24-23Q-1 4 13 4q5 0 9 3 4-3 9-3 14 0 15 17 0 23-24 23z" fill="#E2473C" /><path d="M22 7q0-9 5-13" stroke="#7A4A2D" strokeWidth="4" strokeLinecap="round" fill="none" /></g><path d="M31 67a57 24 0 0 0 114 0q-20 16-57 16T31 67z" fill="#2B1E48" />
    {[56, 120].map((x) => <g key={x}><circle cx={x} cy="24" r="17" fill="#fff" stroke="#8A7CC4" strokeWidth="4" /><circle cx={x + (88 - x) * 0.12} cy="29" r="8" fill={INK} /></g>)}
  </>,
  'marble-run': () => <>
    <path d="M12 20Q48 86 88 88" fill="none" stroke="#F5BE41" strokeWidth="12" strokeLinecap="round" /><circle cx="94" cy="50" r="37" fill="none" stroke="#EE6C5E" strokeWidth="12" /><path d="M88 88q44 2 76-12" fill="none" stroke="#4FA9D8" strokeWidth="12" strokeLinecap="round" />
    <Ball x={34} y={26} r={15} fill="#A77BCB" /><Ball x={150} y={60} r={13} fill="#73B85C" />
  </>,
  'pin-rescue': () => <>
    <path d="M34 0v90q0 6 6 6h78q6 0 6-6V0" fill="#FFF3DF" stroke="#C9823F" strokeWidth="9" strokeLinejoin="round" /><Ball x={56} y={33} r={13} fill="#EE6C5E" /><Ball x={81} y={33} r={13} fill="#4FA9D8" /><Ball x={105} y={33} r={12} fill="#F5BE41" /><Ball x={68} y={12} r={12} fill="#73B85C" /><Ball x={93} y={12} r={12} fill="#A77BCB" />
    <path d="M42 53h92" stroke="#D86A72" strokeWidth="9" strokeLinecap="round" /><circle cx="148" cy="53" r="13" fill="none" stroke="#D86A72" strokeWidth="9" /><Head kind="pig" x={61} y={59} size={37} />
  </>,
  'pizza-oven': () => <>
    <path d="M30 20Q88-10 146 20L96 90q-8 8-16 0z" fill="#F7C64B" /><path d="M24 24Q88-10 152 24" fill="none" stroke="#C9823F" strokeWidth="15" strokeLinecap="round" /><path d="M66 74q2 14 8 6M112 66q-1 18-9 12" fill="none" stroke="#F7C64B" strokeWidth="8" strokeLinecap="round" />
    <g fill="#D8455B"><circle cx="66" cy="36" r="11" /><circle cx="108" cy="36" r="11" /><circle cx="87" cy="64" r="10" /></g><path d="M85 28l8 7M82 48l-9 5M103 54l-4 8" stroke="#5FA352" strokeWidth="6" strokeLinecap="round" />
  </>,
  'river-ferry': () => <>
    <path d="M88 50V6" stroke="#8C5B3A" strokeWidth="6" strokeLinecap="round" /><path d="M91 7l36 11-36 12z" fill="#EE6C5E" /><Head kind="bear" x={48} y={20} size={36} /><Head kind="cat" x={94} y={28} size={30} />
    <path d="M26 52h124q-4 38-34 40H60q-30-2-34-40z" fill="#F5A83F" /><rect x="20" y="47" width="136" height="13" rx="6.5" fill="#FFF3DF" /><path d="M8 82q13-10 27 0t27 0 27 0 27 0 27 0 25 0v14H8z" fill="#4FA9D8" />
  </>,
  'rocket-ride': () => <>
    <Star x={36} y={28} size={26} /><Star x={146} y={64} size={22} />
    <g transform="rotate(28 88 50)"><path d="M78 80q10 24 20 0z" fill="#F5A83F" stroke="#F5A83F" strokeWidth="6" strokeLinejoin="round" /><path d="M68 52 50 80l20-3zM108 52l18 28-20-3z" fill="#8A7CC4" stroke="#8A7CC4" strokeWidth="5" strokeLinejoin="round" /><path d="M88-4q27 26 22 84H66Q61 22 88-4z" fill="#FFF8EB" /><path d="M88-4q15 14 20 38H68q5-24 20-38z" fill="#E2574A" /><circle cx="88" cy="50" r="13" fill="#8FD3F0" stroke="#4A4C8C" strokeWidth="5" /></g>
  </>,
  'snow-friends': () => <>
    <path d="M58 62 26 40M118 62l32-22" stroke="#8C5B3A" strokeWidth="6" strokeLinecap="round" /><circle cx="88" cy="70" r="32" fill="#fff" /><circle cx="88" cy="34" r="23" fill="#fff" /><path d="M66 72a32 32 0 0 0 50 12q-24 8-50-12z" fill="#DCEAF2" />
    <path d="M68 48q20 12 40 0l3 9q-23 14-46 0z" fill="#EE6C5E" /><path d="M100 54l9 20-11 3-7-20z" fill="#D9503F" /><path d="M66 16h44" stroke="#4A4C8C" strokeWidth="7" strokeLinecap="round" /><path d="M73-4h30v20H73z" fill="#4A4C8C" /><Eyes x={88} y={29} gap={9} r={3.8} /><path d="M87 34l19 5-19 4z" fill="#EF8A3C" />
  </>,
  'splash-pond': () => <>
    <ellipse cx="88" cy="82" rx="76" ry="14" fill="#4FA9D8" /><ellipse cx="80" cy="79" rx="56" ry="12" fill="#5C9A48" /><path d="M80 79l58-9-4 12z" fill="#4FA9D8" />
    <path d="M52 76Q38 60 56 54M108 76q14-16-4-22" fill="none" stroke="#69A852" strokeWidth="12" strokeLinecap="round" /><ellipse cx="80" cy="58" rx="33" ry="23" fill="#8ACB6B" /><circle cx="63" cy="29" r="13" fill="#8ACB6B" /><circle cx="97" cy="29" r="13" fill="#8ACB6B" /><circle cx="63" cy="28" r="9" fill="#fff" /><circle cx="97" cy="28" r="9" fill="#fff" /><Eyes x={80} y={29} gap={17} r={5} />
    <path d="M62 50q18 14 36 0" fill="none" stroke="#3F7231" strokeWidth="3.6" strokeLinecap="round" /><g fill="#F292B4"><ellipse cx="140" cy="66" rx="7" ry="13" /><ellipse cx="129" cy="69" rx="6" ry="12" transform="rotate(-34 129 69)" /><ellipse cx="151" cy="69" rx="6" ry="12" transform="rotate(34 151 69)" /></g>
  </>,
  'squish-slice': () => <>
    <path d="M12 26h152q-4 68-76 68T12 26z" fill="#4E9A4B" /><path d="M20 26h136q-6 58-68 58T20 26z" fill="#E9F3C4" /><path d="M28 26h120q-6 50-60 50T28 26z" fill="#EE5D5A" />
    <Eyes x={88} y={42} gap={17} r={5} /><path d="M78 54q10 9 20 0" fill="none" stroke={INK} strokeWidth="3.4" strokeLinecap="round" /><g fill="#4B2A25">{[[46, 38], [54, 56], [122, 56], [130, 38], [88, 68]].map(([x, y]) => <ellipse key={x} cx={x} cy={y} rx="3.4" ry="5" />)}</g>
  </>,
  'toy-claw': () => <>
    <path d="M88 0v14" stroke="#7B8794" strokeWidth="8" /><rect x="68" y="10" width="40" height="18" rx="8" fill="#4FA9B8" /><path d="M72 28Q42 40 46 66l14 10M104 28q30 12 26 38l-14 10" fill="none" stroke="#7B8794" strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
    <Star x={88} y={60} size={62} /><Eyes x={88} y={58} gap={8} r={4} /><path d="M82 67q6 5 12 0" fill="none" stroke={INK} strokeWidth="3" strokeLinecap="round" />
  </>,
  'wash-day': () => <>
    <path d="M44 42h88l-9 48q-1 6-8 6H61q-7 0-8-6z" fill="#EE6C5E" /><path d="M47 56h82l-2 11H49z" fill="#FFF3DF" /><path d="M46 42Q50-2 88-2t42 44" fill="none" stroke="#AEBBC6" strokeWidth="6" />
    <Suds at={[[54, 38, 13], [74, 31, 16], [97, 30, 17], [120, 38, 13], [146, 18, 9], [30, 20, 7]]} /><g transform="rotate(-14 142 80)"><rect x="124" y="66" width="42" height="28" rx="8" fill="#F7CB45" /><g fill="#D9A62B"><circle cx="135" cy="75" r="3.4" /><circle cx="150" cy="82" r="4" /><circle cx="154" cy="72" r="2.6" /></g></g>
  </>,
  'element-sandbox': () => <>
    <path d="M36 96 70 44h36l34 52z" fill="#7B6A78" stroke="#7B6A78" strokeWidth="6" strokeLinejoin="round" /><path d="M68 46h40l-5 16q-6 8-11-1-5 16-12 2-5 6-9-2z" fill="#F26B2E" />
    <g className="km-lava" fill="#F5BE41"><circle cx="88" cy="28" r="8" /><circle cx="68" cy="18" r="6" fill="#F26B2E" /><circle cx="110" cy="16" r="6" fill="#EE6C5E" /><circle cx="54" cy="36" r="5" /><circle cx="124" cy="36" r="5" /></g>
  </>,
};

const CAR_COLORS = [['#4FA9B8', '#3B8896'], ['#EFA63A', '#CF8522'], ['#7FB069', '#5F8F4B'], ['#D86A72', '#B64E57'], ['#8A7CC4', '#6B5EA5']];

function Wheels({at, r = 17}) {
  return at.map((x) => <g key={x} className="km-roll"><circle cx={x} cy={166 - r} r={r} fill="#4B3A33" /><circle cx={x} cy={166 - r} r={r * 0.55} fill="#F2D9A8" /><path d={`M${x} ${166 - r * 1.8}v${r * 1.6}M${x - r * 0.8} ${166 - r}h${r * 1.6}`} stroke="#4B3A33" strokeWidth="3" /></g>);
}

function Cargo({id, thumb, clip}) {
  const Toy = TOYS[id];
  if (Toy) return <g transform="translate(12 2)"><Toy /></g>;
  if (!thumb) return <><rect x="56" y="30" width="88" height="70" rx="9" fill="#D9A05B" /><path d="M56 54h88M100 30v24" stroke="#B57D3D" strokeWidth="6" /></>;
  return <><clipPath id={clip}><rect x="32" y="8" width="136" height="92" rx="14" /></clipPath><image href={thumb} x="32" y="8" width="136" height="92" preserveAspectRatio="xMidYMid slice" clipPath={`url(#${clip})`} /></>;
}

export function CarArt({id, index, thumb}) {
  const [body, shade] = CAR_COLORS[index % CAR_COLORS.length];
  return (
    <svg className="km-svg" viewBox="0 0 200 170" aria-hidden="true">
      <path d="M-6 138h212" stroke="#4B3A33" strokeWidth="7" />
      <g className="km-cargo"><Cargo id={id} thumb={thumb} clip={`km-car-${index}`} /></g>
      <path d="M12 92h176l-7 44q-1 8-9 8H28q-8 0-9-8z" fill={body} /><path d="M18 128h164l-1 8q-1 8-9 8H28q-8 0-9-8z" fill={shade} /><rect x="6" y="86" width="188" height="13" rx="6.5" fill={shade} />
      <Wheels at={[52, 148]} />
    </svg>
  );
}

export function BalloonArt() {
  return (
    <svg className="km-svg" viewBox="0 0 200 236" aria-hidden="true">
      <path d="M62 158 78 200M138 158l-16 42M100 176v24" stroke="#8C5B3A" strokeWidth="5" strokeLinecap="round" />
      <circle cx="100" cy="92" r="86" fill="#FFFDF7" /><path d="M14 92a86 86 0 0 1 172 0z" fill="#E4503F" /><path d="M150 22a86 86 0 0 1 36 70h-34q0-42-24-79 12 3 22 9z" fill="#C73E30" /><path d="M186 92a86 86 0 0 1-58 81q24-33 24-81z" fill="#E9DFCB" />
      <path d="M40 56q14-26 40-34" stroke="#fff" strokeWidth="11" strokeLinecap="round" fill="none" opacity="0.7" />
      <circle cx="100" cy="92" r="86" fill="none" stroke="#3B322B" strokeWidth="8" /><path d="M14 92h172" stroke="#3B322B" strokeWidth="12" /><circle cx="100" cy="92" r="26" fill="#FFFDF7" stroke="#3B322B" strokeWidth="11" /><circle cx="100" cy="92" r="9" fill="#D8C7AC" />
      <path d="M70 198h60l-6 30q-1 6-7 6H83q-6 0-7-6z" fill="#D9A05B" /><rect x="64" y="194" width="72" height="11" rx="5.5" fill="#B57D3D" />
    </svg>
  );
}

export function GameArt({id, thumb}) {
  if (id === POKEMON) return <BalloonArt />;
  const Place = PLACES[id]?.Art;
  return Place
    ? <svg className="km-svg" viewBox="0 0 300 260" aria-hidden="true"><Place /></svg>
    : <svg className="km-svg" viewBox="8 -8 184 112" aria-hidden="true"><Cargo id={id} thumb={thumb} clip={`km-art-${id || 'box'}`} /></svg>;
}

export function EngineArt() {
  return (
    <svg className="km-svg" viewBox="0 0 220 170" aria-hidden="true">
      <path d="M120 138h106" stroke="#4B3A33" strokeWidth="7" />
      <g className="km-smoke" fill="#fff"><circle cx="54" cy="20" r="11" /><circle cx="54" cy="20" r="11" /><circle cx="54" cy="20" r="11" /></g>
      <path d="M40 34h30l-5 34H45z" fill="#4B3A33" /><rect x="34" y="28" width="42" height="12" rx="6" fill="#F2B84B" />
      <path d="M96 54q0-14 15-14t15 14z" fill="#F2B84B" />
      <rect x="20" y="58" width="130" height="68" rx="30" fill="#E2574A" /><rect x="96" y="58" width="12" height="68" fill="#F2B84B" />
      <circle cx="48" cy="92" r="24" fill="#FFF3DF" /><Eyes x={46} y={87} gap={8} r={4.4} /><path d="M39 98q7 7 14 0" fill="none" stroke={INK} strokeWidth="3" strokeLinecap="round" />
      <path d="M134 28h72v104h-72z" fill="#C4412F" /><rect x="124" y="18" width="92" height="15" rx="7" fill="#4A4C8C" />
      <rect x="146" y="44" width="48" height="42" rx="8" fill="#CDEBF5" />
      <clipPath id="km-cab"><rect x="146" y="44" width="48" height="42" rx="8" /></clipPath>
      <g clipPath="url(#km-cab)"><Head kind="pig" x={150} y={48} size={42} /></g>
      <path d="M20 122h190v14q0 6-6 6H38q-20 0-30 10 0-22 12-30z" fill="#4A4C8C" />
      <Wheels at={[60, 104]} r={16} /><Wheels at={[172]} r={24} />
    </svg>
  );
}

export function CabooseArt() {
  return (
    <svg className="km-svg" viewBox="0 0 200 170" aria-hidden="true">
      <path d="M-6 138h60" stroke="#4B3A33" strokeWidth="7" />
      <rect x="22" y="38" width="156" height="104" rx="10" fill="#4A4C8C" /><rect x="8" y="24" width="184" height="19" rx="9.5" fill="#E2574A" /><rect x="70" y="8" width="60" height="20" rx="7" fill="#C4412F" />
      <g className="km-bob"><path d="M89 48h22v20h17l-28 27-28-27h17z" fill="#F7CB45" stroke="#F7CB45" strokeWidth="7" strokeLinejoin="round" /></g>
      <rect x="14" y="128" width="172" height="14" rx="6" fill="#E2574A" /><Wheels at={[52, 148]} />
    </svg>
  );
}

export function DuckArt() {
  return (
    <svg className="km-svg" viewBox="0 0 100 90" aria-hidden="true">
      <path className="km-foot" d="M44 70v14h-9M60 70v14h-9" stroke="#EF8A3C" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <path d="M22 48Q30 40 34 44q4 4 24 2 14-2 34-10 2 38-34 38-34 0-36-26z" fill="#fff" /><path d="M48 54q14 14 32-2-4 20-20 18-12-3-12-16z" fill="#E4E9EC" />
      <circle cx="30" cy="28" r="19" fill="#fff" /><path d="M14 27Q0 28 2 34q8 6 16 1z" fill="#EF8A3C" /><Eyes x={26} y={23} gap={0.01} r={3.6} />
      <path d="M15 43q14 9 27 1" stroke="#4FA9D8" strokeWidth="6" strokeLinecap="round" fill="none" />
    </svg>
  );
}

export function FrogArt() {
  return (
    <svg className="km-svg" viewBox="0 0 100 86" aria-hidden="true">
      <path d="M16 78Q2 56 22 46M84 78q14-22-6-32" stroke="#5C9A48" strokeWidth="14" strokeLinecap="round" fill="none" />
      <ellipse cx="50" cy="54" rx="34" ry="28" fill="#78B85C" /><ellipse cx="50" cy="66" rx="22" ry="16" fill="#CBE59F" />
      <circle cx="31" cy="24" r="13" fill="#78B85C" /><circle cx="69" cy="24" r="13" fill="#78B85C" /><circle cx="31" cy="23" r="9" fill="#fff" /><circle cx="69" cy="23" r="9" fill="#fff" />
      <Eyes x={50} y={24} gap={19} r={5} />
      <path d="M31 46q19 15 38 0" stroke="#3F7231" strokeWidth="3.6" strokeLinecap="round" fill="none" /><Cheeks x={50} y={46} gap={26} fill="#F08B7E" />
      <path d="M34 80h-13M66 80h13" stroke="#5C9A48" strokeWidth="9" strokeLinecap="round" />
    </svg>
  );
}

export function FlowerArt({fill}) {
  return (
    <svg className="km-svg" viewBox="0 0 60 100" aria-hidden="true">
      <path d="M30 98V40" stroke="#4E8B47" strokeWidth="6" strokeLinecap="round" /><path d="M30 80q-20 2-22-14 18-2 22 14zM30 88q18 0 20-14-17-1-20 14z" fill="#5FA352" />
      <g className="km-petals"><circle cx="30" cy="30" r="30" fill="none" />{[0, 72, 144, 216, 288].map((turn) => <ellipse key={turn} cx="30" cy="14" rx="10.5" ry="13" fill={fill} transform={`rotate(${turn} 30 30)`} />)}<circle cx="30" cy="30" r="9" fill="#FCE08A" /></g>
    </svg>
  );
}

const FRUIT_SPOTS = [[62, 92], [138, 92], [100, 56], [76, 128], [126, 128]];
const LEAF = ['#8FCB62', '#79BD58', '#68AF52'];

function StarFruit({x, y, full}) {
  return <path className={full ? 'km-star-full' : undefined} d="M0-15l4.6 9.4 10.4 1.5-7.5 7.3 1.8 10.3L0 8.6l-9.3 4.9 1.8-10.3-7.5-7.3 10.4-1.5z" transform={`translate(${x} ${y})`} fill={full ? '#FFD84D' : '#fff'} fillOpacity={full ? 1 : 0.4} stroke={full ? '#F2A93B' : '#fff'} strokeOpacity={full ? 1 : 0.6} strokeWidth="2.5" strokeLinejoin="round" />;
}

// Each size keeps everything from the one before, so a child sees what is new.
export function TreeArt({size, stars}) {
  const grown = Math.min(1, 0.42 + size * 0.145);
  const has = (at) => size >= at;
  return (
    <svg className="km-svg" viewBox="0 0 200 240" aria-hidden="true">
      <ellipse cx="100" cy="232" rx={36 + size * 4} ry="8" fill="#2F5B33" opacity="0.18" />
      {has(12) && <g className="km-spin-slow">{Array.from({length: 10}, (_, i) => <path key={i} d="M100 92 90-26h20z" fill="#FFE27A" opacity="0.5" transform={`rotate(${i * 36} 100 92)`} />)}</g>}
      <g transform={`translate(100 232) scale(${grown}) translate(-100 -232)`}>
        <path d="M84 234q8-40 4-84h24q-4 44 4 84z" fill="#9B6B43" />
        {has(3) && <path d="M90 176Q66 168 56 146M110 170q22-6 32-28" fill="none" stroke="#9B6B43" strokeWidth="10" strokeLinecap="round" />}
        <g className="km-petals">
          {has(2) ? <><circle cx="58" cy="106" r="42" fill={LEAF[2]} /><circle cx="142" cy="106" r="42" fill={LEAF[2]} /><circle cx="100" cy="118" r="44" fill={LEAF[1]} /><circle cx="100" cy="66" r="48" fill={LEAF[0]} /></> : <><circle cx="100" cy="104" r="54" fill={LEAF[0]} /><circle cx="76" cy="122" r="30" fill={LEAF[1]} /></>}
          {FRUIT_SPOTS.map(([x, y], i) => <StarFruit key={x + y} x={x} y={y} full={i < stars} />)}
        </g>
        {has(1) && <><Eyes x={100} y={186} gap={8} r={3.4} /><path d="M95 194q5 5 10 0" fill="none" stroke={INK} strokeWidth="2.4" strokeLinecap="round" /></>}
        {has(4) && [[40, '#EE6C5E'], [160, '#6FA8E8'], [60, '#F7D154'], [142, '#F292B4']].map(([x, fill]) => <g key={x}><path d={`M${x} 234v-14`} stroke="#5B9A48" strokeWidth="4" /><circle cx={x} cy="216" r="8" fill={fill} /><circle cx={x} cy="216" r="3.4" fill="#FFF3DF" /></g>)}
        {has(5) && <g><path d="M22 150q18 8 38 0-2 16-19 16t-19-16z" fill="#C98F4E" /><Ball x={34} y={148} r={6} fill="#9AD6EE" /><Ball x={47} y={148} r={6} fill="#F9C2D4" /></g>}
        {has(6) && <g className="km-swing"><path d="M140 146v56M164 142v60" stroke="#8C5B3A" strokeWidth="3" /><rect x="134" y="200" width="36" height="7" rx="3" fill="#E2574C" /><g transform="translate(137 168) scale(.3)">{HEADS.pig()}</g></g>}
        {has(7) && <g><path d="M22 96q38 40 78 38t78-38" fill="none" stroke="#7A5A48" strokeWidth="2.5" />{[[36, 110, '#FFD84D'], [62, 126, '#EE6C5E'], [100, 134, '#6FC3E8'], [138, 126, '#A77BCB'], [164, 110, '#F5A83F']].map(([x, y, fill]) => <g key={x}><rect x={x - 6} y={y} width="12" height="15" rx="5" fill={fill} /><circle cx={x} cy={y + 8} r="3" fill="#FFF6D2" /></g>)}</g>}
        {has(8) && <g><path d="M72 88v-26l28-22 28 22v26z" fill="#E8B878" /><path d="M64 66l36-30 36 30" fill="none" stroke="#C4412F" strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" /><rect x="90" y="64" width="20" height="24" rx="9" fill="#6B4034" /><rect x="66" y="86" width="68" height="7" rx="3" fill="#A9713A" /></g>}
        {has(9) && <g stroke="#A9713A" strokeWidth="4" strokeLinecap="round"><path d="M80 92l-10 140M96 92l-10 140" />{[112, 134, 156, 178, 200, 220].map((y) => <path key={y} d={`M${79 - (y - 92) / 14} ${y}h16`} />)}</g>}
        {has(10) && <g transform="translate(148 38)"><g className="km-bob"><path d="M0 22Q-3-2 16-2t16 24q0 16-16 16T0 22z" fill="#A77BCB" /><circle cx="9" cy="12" r="8" fill="#fff" /><circle cx="23" cy="12" r="8" fill="#fff" /><Eyes x={16} y={12} gap={7} r={4} /><path d="M12 19h8l-4 6z" fill="#F5A83F" /></g></g>}
        {has(11) && <g><path d="M46 60Q30 20 34-4" fill="none" stroke="#7A5A48" strokeWidth="2" /><path d="M34-44l22 24-22 24-22-24z" fill="#EE6C5E" /><path d="M34-44v48M12-20h44" stroke="#FFF3DF" strokeWidth="3" /></g>}
        {has(12) && <path d="M74 20l-6-34 18 14 14-22 14 22 18-14-6 34z" fill="#FFD84D" stroke="#F2A93B" strokeWidth="4" strokeLinejoin="round" />}
      </g>
    </svg>
  );
}

export function CloudArt() {
  return <svg className="km-svg" viewBox="0 0 160 90" aria-hidden="true"><path d="M36 80q-30 0-30-24 0-22 26-22Q40 8 70 10q24 2 30 24 14-10 28 0 12 8 8 20 18 2 16 14-2 12-20 12z" fill="#fff" /><Eyes x={78} y={48} gap={13} r={4} /><path d="M72 58q6 5 12 0" stroke={INK} strokeWidth="2.8" strokeLinecap="round" fill="none" /></svg>;
}

export function SunMoonArt({night}) {
  return night
    ? <svg className="km-svg" viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="52" fill="#FFF1BF" opacity="0.18" /><circle cx="60" cy="60" r="38" fill="#FBE59A" /><circle cx="76" cy="44" r="6" fill="#EBCB72" /><circle cx="46" cy="82" r="5" fill="#EBCB72" /><path d="M42 58q5 5 10 0M66 58q5 5 10 0M52 70q7 6 14 0" fill="none" stroke="#8A6A34" strokeWidth="3" strokeLinecap="round" /></svg>
    : <svg className="km-svg" viewBox="0 0 120 120" aria-hidden="true"><g className="km-rays" stroke="#FBC94A" strokeWidth="8" strokeLinecap="round"><circle cx="60" cy="60" r="56" fill="none" stroke="none" />{[0, 45, 90, 135, 180, 225, 270, 315].map((turn) => <path key={turn} d="M60 4v11" transform={`rotate(${turn} 60 60)`} />)}</g><circle cx="60" cy="60" r="35" fill="#FDD35B" /><circle cx="48" cy="56" r="4.4" fill="#8A5A24" /><circle cx="72" cy="56" r="4.4" fill="#8A5A24" /><path d="M49 68q11 10 22 0" fill="none" stroke="#8A5A24" strokeWidth="3.6" strokeLinecap="round" /><circle cx="39" cy="66" r="5" fill="#F79C5A" opacity="0.6" /><circle cx="81" cy="66" r="5" fill="#F79C5A" opacity="0.6" /></svg>;
}

export function PeekersArt() {
  return <svg className="km-svg" viewBox="0 0 178 62" aria-hidden="true"><Head kind="pig" x={0} y={2} size={58} className="kw-peer" /><Head kind="bear" x={60} y={0} size={58} className="kw-peer" /><Head kind="cat" x={120} y={2} size={58} className="kw-peer" /></svg>;
}

const HIDING = {
  cow: () => <><path d="M34 98q-22-2-20-20 2-14 18-14 2-17 20-15 8-14 25-9 14-10 27 2 17-4 22 11 20-3 22 14 14 4 11 18-3 13-18 13z" fill="#4E8B47" /><g fill="#69A852"><circle cx="50" cy="70" r="9" /><circle cx="86" cy="62" r="10" /><circle cx="122" cy="74" r="9" /></g><g fill="#EE6C5E"><circle cx="66" cy="84" r="4" /><circle cx="104" cy="82" r="4" /><circle cx="36" cy="82" r="4" /></g></>,
  bear: () => <><path d="M32 56h112l-9 36q-1 6-8 6H49q-7 0-8-6z" fill="#C9823F" /><path d="M38 70h100M42 84h92M60 58l5 38M88 58v38M116 58l-5 38" stroke="#A6652C" strokeWidth="4" /><path d="M26 50h124v13q-15 12-31 0-15 12-31 0-15 12-31 0-15 12-31 0z" fill="#EE6C5E" /></>,
  pig: () => <><ellipse cx="88" cy="78" rx="66" ry="21" fill="#EE6C5E" /><path d="M36 65q10-6 24-8l6 41q-19-2-30-8zM140 65q-10-6-24-8l-6 41q19-2 30-8z" fill="#FFF8EB" /></>,
  cat: () => <><rect x="38" y="58" width="100" height="40" rx="6" fill="#4FA9D8" /><rect x="30" y="48" width="116" height="17" rx="6" fill="#3787B4" /><path d="M79 48h18v50H79z" fill="#F7CB45" /></>,
  bunny: () => <><path d="M16 98q-4-26 18-31 8-16 26-10 26-12 48-1 21-5 28 11 24 4 22 31z" fill="#6B6470" /><path d="M36 72q8-6 18-5M112 66q12 0 18 8" fill="none" stroke="#918997" strokeWidth="6" strokeLinecap="round" /></>,
};

export function FriendArt({kind}) {
  const Prop = HIDING[kind];
  return (
    <svg className="km-svg" viewBox="-4 -14 184 112" aria-hidden="true">
      <g className="kw-hider"><Head kind={kind} x={54} y={kind === 'bunny' ? 2 : -10} size={68} className="kw-peer" /></g>
      <Prop />
    </svg>
  );
}

export function FriendFace({kind}) {
  return <svg viewBox="0 0 100 100" aria-hidden="true"><Head kind={kind} x={0} y={0} size={100} /></svg>;
}

export function MoonPartyArt({friends, here}) {
  return (
    <svg className="km-svg" viewBox="0 0 300 150" aria-hidden="true">
      <path d="M-10 150Q30 58 150 58t160 92z" fill="#F7E3A1" /><g fill="#E8CB7C"><ellipse cx="74" cy="126" rx="19" ry="8" /><ellipse cx="226" cy="122" rx="22" ry="9" /><ellipse cx="150" cy="134" rx="14" ry="6" /></g>
      {friends.map((friend, i) => {
        const size = 54;
        const x = 150 + (i - (friends.length - 1) / 2) * 57 - size / 2;
        const y = 26 + Math.abs(i - (friends.length - 1) / 2) ** 2 * 9;
        return here.includes(friend)
          ? <g key={friend} className="kw-guest"><Head kind={friend} x={x} y={y} size={size} /></g>
          : <g key={friend}><circle cx={x + size / 2} cy={y + size / 2} r="21" fill="#4A4C8C" stroke="#8F90C9" strokeWidth="3" strokeDasharray="6 6" /><path d={`M${x + 21} ${y + 22}q0-7 7-7t6 7q0 4-7 7v4m0 7v.5`} fill="none" stroke="#C9CAF0" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" /></g>;
      })}
    </svg>
  );
}

const BITS = {
  tree: () => <><path d="M43 60h14v38H43z" fill="#8C5B3A" /><circle cx="50" cy="38" r="31" fill="#5C9A48" /><circle cx="33" cy="52" r="19" fill="#5C9A48" /><circle cx="68" cy="52" r="19" fill="#5C9A48" /><circle cx="40" cy="28" r="9" fill="#73B85C" /></>,
  sunflower: () => <><path d="M50 98V52" stroke="#5C9A48" strokeWidth="7" strokeLinecap="round" /><path d="M50 82q-20 2-22-14 18-2 22 14z" fill="#5C9A48" />{[0, 45, 90, 135, 180, 225, 270, 315].map((turn) => <ellipse key={turn} cx="50" cy="13" rx="9" ry="15" fill="#F5A83F" transform={`rotate(${turn} 50 34)`} />)}<circle cx="50" cy="34" r="14" fill="#8C5B3A" /></>,
  lily: () => <><path d="M50 74 92 56a44 22 0 1 0 4 20z" fill="#5C9A48" /><g fill="#F292B4"><ellipse cx="42" cy="52" rx="7" ry="15" /><ellipse cx="29" cy="56" rx="6" ry="13" transform="rotate(-36 29 56)" /><ellipse cx="55" cy="56" rx="6" ry="13" transform="rotate(36 55 56)" /></g></>,
  crystal: () => <><path d="M20 98 30 42l14-14 10 16 2 54z" fill="#8FD3F0" /><path d="M30 42l14-14 2 70H20z" fill="#BFE8F8" /><path d="M54 98l6-32 13-12 12 14-2 30z" fill="#C9A3E8" /><path d="M60 66l13-12-2 44H54z" fill="#DFC6F4" /></>,
  planet: () => <><circle cx="50" cy="50" r="27" fill="#EE8A6C" /><path d="M26 40q22 10 48 0M24 56q26 12 52 0" stroke="#F6B08F" strokeWidth="6" fill="none" /><ellipse cx="50" cy="50" rx="46" ry="11" fill="none" stroke="#F7E3A1" strokeWidth="5" transform="rotate(-18 50 50)" /></>,
};

function Bit({kind, left, right, top, turn = 0}) {
  const Shape = BITS[kind];
  return <svg className="kw-bit" viewBox="0 0 100 100" style={{left, right, top, transform: `rotate(${turn}deg)`}} aria-hidden="true"><Shape /></svg>;
}

export const WORLD_ART = {
  road: () => <>
    <svg className="kw-scene" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
      {['M-60 190H760q190 0 190 170T760 530H240Q50 530 50 700t190 170h820', 'M-60 330H780q160 0 160 215T780 760H-60'].map((d, i) => <g key={d} className={`kw-lanes-${3 - i}`} fill="none"><path className="kw-tarmac" d={d} stroke="#7B8794" /><path className="kw-dashes" d={d} stroke="#FFF3DF" /></g>)}
    </svg>
    <Bit kind="tree" left="-5%" top="38%" /><Bit kind="tree" right="-5%" top="60%" />
  </>,
  garden: () => <>
    <svg className="kw-scene" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true"><path d="M-20 300Q250 180 500 300t520 0v220Q750 640 500 520T-20 520z" fill="#B7D77A" opacity="0.7" /><path d="M-20 760q260-90 520 0t520 0v260H-20z" fill="#B7D77A" opacity="0.7" /></svg>
    <Bit kind="sunflower" left="-4%" top="30%" /><Bit kind="sunflower" right="-4%" top="28%" />
  </>,
  pond: () => <>
    <svg className="kw-scene" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true"><g fill="none" stroke="#fff" strokeOpacity="0.45" strokeWidth="5" strokeLinecap="round">{[[60, 120], [560, 90], [780, 330], [130, 420], [470, 520], [820, 690], [90, 760], [420, 910]].map(([x, y]) => <path key={x} d={`M${x} ${y}q35-26 70 0t70 0`} />)}</g></svg>
    <Bit kind="lily" left="-4%" top="36%" /><Bit kind="lily" right="-3%" top="34%" />
  </>,
  fair: () => <>
    <svg className="kw-scene" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">{[0, 2, 4, 6, 8].map((i) => <path key={i} d={`M500 1000 ${i * 200 - 400} -20h200z`} fill="#fff" opacity="0.2" />)}</svg>
    <svg className="kw-bunting" viewBox="0 0 1000 60" preserveAspectRatio="none" aria-hidden="true"><path d="M0 6q250 44 500 0q250 44 500 0" fill="none" stroke="#8A5A44" strokeWidth="3" />{Array.from({length: 20}, (_, i) => <path key={i} d={`M${i * 50 + 6} ${9 + Math.abs(Math.sin((i + 0.5) / 10 * Math.PI)) * 20}h38l-19 28z`} fill={['#EE6C5E', '#F5BE41', '#73B85C', '#4FA9D8', '#A77BCB'][i % 5]} />)}</svg>
  </>,
  cave: () => <><Bit kind="crystal" left="-3%" top="38%" /><Bit kind="crystal" right="-3%" top="36%" turn={-8} /><Bit kind="crystal" left="5%" top="80%" turn={6} /></>,
  space: () => <>
    {Array.from({length: 26}, (_, i) => <i key={i} className="kw-star" style={{position: 'absolute', left: `${(i * 37) % 97 + 1}%`, top: `${(i * 29) % 94 + 3}%`, width: 4 + i % 3 * 2, height: 4 + i % 3 * 2, borderRadius: '50%', background: '#FFF6D2'}} />)}
    <Bit kind="planet" left="4%" top="16%" /><Bit kind="planet" right="5%" top="34%" turn={30} />
  </>,
};
