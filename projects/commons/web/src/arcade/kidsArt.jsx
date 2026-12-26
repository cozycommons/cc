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
};

function Head({kind, x, y, size, className}) {
  const Shape = HEADS[kind];
  return <g transform={`translate(${x} ${y}) scale(${size / 100})`}><g className={className}><Shape /></g></g>;
}

function Barn() {
  return <>
    <ellipse cx="150" cy="248" rx="138" ry="12" fill="#2F5B33" opacity="0.18" />
    <path d="M42 104 150 26l108 78v142H42z" fill="#D9503F" />
    <path d="M150 26l108 78v142H150z" fill="#C4412F" opacity="0.5" />
    <path d="M42 128h216M42 160h216M42 192h216M42 224h216" stroke="#A93527" strokeWidth="2" opacity="0.4" />
    <path d="M24 112 150 18l126 94" fill="none" stroke="#6B4034" strokeWidth="18" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="150" cy="80" r="17" fill="#6B4034" stroke="#FFF3DF" strokeWidth="6" />
    <path d="M150 64v32M134 80h32" stroke="#FFF3DF" strokeWidth="4" />
    <clipPath id="km-barn-door"><rect x="98" y="122" width="104" height="124" rx="6" /></clipPath>
    <rect x="98" y="122" width="104" height="124" rx="6" fill="#40231C" />
    <path d="M98 246v-22q26-14 52-4 28-10 52 4v22z" fill="#E7B858" clipPath="url(#km-barn-door)" />
    <g clipPath="url(#km-barn-door)">
      <g className="km-peek">
        <path d="M112 262q0-38 38-38t38 38z" fill="#FFF8EB" />
        <Head kind="cow" x={104} y={146} size={92} className="km-head" />
      </g>
    </g>
    {[['km-door-l', 98], ['km-door-r', 150]].map(([name, x]) => (
      <g key={name} className={name}>
        <rect x={x} y="124" width="52" height="122" fill="#E4604E" stroke="#FFF3DF" strokeWidth="6" />
        <path d={`M${x + 3} 127l46 116M${x + 49} 127 ${x + 3} 243`} stroke="#FFF3DF" strokeWidth="5" />
      </g>
    ))}
    <rect x="42" y="114" width="216" height="11" rx="5" fill="#6B4034" />
  </>;
}

function Tub() {
  return <>
    <ellipse cx="150" cy="246" rx="126" ry="12" fill="#2F5B33" opacity="0.18" />
    <path d="M72 226q-6 16-16 18M228 226q6 16 16 18" stroke="#E2A93B" strokeWidth="13" strokeLinecap="round" fill="none" />
    <g className="km-bob"><Head kind="pig" x={96} y={48} size={108} className="km-head" /></g>
    <g fill="#fff">
      <circle cx="146" cy="52" r="15" /><circle cx="162" cy="46" r="12" /><circle cx="132" cy="58" r="10" />
    </g>
    <path d="M30 142h240l-14 60q-8 32-42 32H86q-34 0-42-32z" fill="#4FA9B8" />
    <path d="M44 176h212l-3 14H47z" fill="#fff" opacity="0.25" />
    <path d="M44 156h30l12 60q-22-4-28-26z" fill="#fff" opacity="0.2" />
    <rect x="20" y="130" width="260" height="22" rx="11" fill="#FFF8EB" />
    <g fill="#fff">
      <circle cx="66" cy="128" r="17" /><circle cx="90" cy="122" r="20" /><circle cx="116" cy="130" r="14" /><circle cx="190" cy="129" r="16" /><circle cx="168" cy="133" r="12" />
    </g>
    <g className="km-rubber" transform="translate(208 88)">
      <path d="M4 34q-2-8 6-7 8 3 14 1-3-20 13-20 15 1 12 16 6 22-14 24H18Q5 48 4 34z" fill="#F7CB45" />
      <path d="M48 18l12 5-12 5z" fill="#EF8A3C" /><circle cx="41" cy="18" r="2.8" fill={INK} />
    </g>
    <g className="km-bubbles" fill="#D5F3F8" fillOpacity="0.75" stroke="#fff" strokeWidth="3">
      <circle cx="60" cy="104" r="11" /><circle cx="236" cy="78" r="8" /><circle cx="92" cy="86" r="7" /><circle cx="214" cy="60" r="13" />
    </g>
  </>;
}

function Picnic() {
  return <>
    <ellipse cx="150" cy="246" rx="126" ry="12" fill="#2F5B33" opacity="0.18" />
    <path d="M84 170q0-52 66-52t66 52v20H84z" fill="#A56F45" />
    <path d="M112 146q38 30 76 0l-6 26h-64z" fill="#5B9BD5" />
    <g className="km-munch"><Head kind="bear" x={92} y={26} size={116} className="km-head" /></g>
    <path d="M58 178 46 244M242 178l12 66" stroke="#8C5B3A" strokeWidth="13" strokeLinecap="round" />
    <path d="M22 158h256l10 50q-14 12-28 0-14 12-28 0-14 12-28 0-14 12-28 0-14 12-28 0-14 12-28 0-14 12-28 0-14 12-28 0-14 12-28 0-12 10-26 0z" fill="#FFF8EB" />
    <g fill="#E8685A">{[0, 1, 2, 3, 4].map((i) => <path key={i} d={`M${36 + i * 52} 158h24l${(i - 2) * 1.6 + 1} 50q-12 7-24 0z`} opacity="0.85" />)}</g>
    <path d="M20 154h260v12H20z" fill="#fff" />
    <ellipse cx="78" cy="154" rx="34" ry="7" fill="#E6EEF2" /><ellipse cx="222" cy="154" rx="34" ry="7" fill="#E6EEF2" />
    <g className="km-apple">
      <path d="M78 152q-24 0-24-23 1-17 15-17 5 0 9 3 4-3 9-3 14 0 15 17 0 23-24 23z" fill="#E2473C" />
      <path d="M78 115q0-9 5-13" stroke="#7A4A2D" strokeWidth="4" strokeLinecap="round" fill="none" /><path d="M82 108q8-9 16-3-6 9-16 3z" fill="#6DAE4F" />
      <ellipse cx="65" cy="124" rx="4" ry="7" fill="#fff" opacity="0.5" />
    </g>
    <circle cx="222" cy="130" r="22" fill="#D9A05B" />
    <g fill="#5E3A24"><circle cx="213" cy="122" r="4" /><circle cx="228" cy="119" r="3.4" /><circle cx="233" cy="133" r="4" /><circle cx="218" cy="138" r="3.6" /><circle cx="209" cy="133" r="2.6" /></g>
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
      <g className="km-breathe"><Head kind="cat" x={118} y={147} size={64} /></g>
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
  'peekaboo-meadow': {Art: Barn, spot: 'barn', sound: 'cow', toy: 'Barn'},
  'bath-time': {Art: Tub, spot: 'tub', sound: 'splash', toy: 'Bath'},
  'snack-time': {Art: Picnic, spot: 'picnic', sound: 'bear', toy: 'Picnic'},
  bedtime: {Art: House, spot: 'house', sound: 'cat', toy: 'Sleepy house'},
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
  'element-sandbox': () => <>
    <path d="M36 96 70 44h36l34 52z" fill="#7B6A78" stroke="#7B6A78" strokeWidth="6" strokeLinejoin="round" /><path d="M68 46h40l-5 16q-6 8-11-1-5 16-12 2-5 6-9-2z" fill="#F26B2E" />
    <g className="km-lava" fill="#F5BE41"><circle cx="88" cy="28" r="8" /><circle cx="68" cy="18" r="6" fill="#F26B2E" /><circle cx="110" cy="16" r="6" fill="#EE6C5E" /><circle cx="54" cy="36" r="5" /><circle cx="124" cy="36" r="5" /></g>
  </>,
};

const CAR_COLORS = [['#4FA9B8', '#3B8896'], ['#EFA63A', '#CF8522'], ['#7FB069', '#5F8F4B'], ['#D86A72', '#B64E57'], ['#8A7CC4', '#6B5EA5']];

function Wheels({at, r = 17}) {
  return at.map((x) => <g key={x} className="km-roll"><circle cx={x} cy={166 - r} r={r} fill="#4B3A33" /><circle cx={x} cy={166 - r} r={r * 0.55} fill="#F2D9A8" /><path d={`M${x} ${166 - r * 1.8}v${r * 1.6}M${x - r * 0.8} ${166 - r}h${r * 1.6}`} stroke="#4B3A33" strokeWidth="3" /></g>);
}

export function CarArt({id, index, thumb}) {
  const [body, shade] = CAR_COLORS[index % CAR_COLORS.length];
  const Toy = TOYS[id];
  return (
    <svg className="km-svg" viewBox="0 0 200 170" aria-hidden="true">
      <path d="M-6 138h212" stroke="#4B3A33" strokeWidth="7" />
      <g className="km-cargo">
        {Toy ? <g transform="translate(12 2)"><Toy /></g> : thumb
          ? <><clipPath id={`km-car-${index}`}><rect x="32" y="8" width="136" height="92" rx="14" /></clipPath><image href={thumb} x="32" y="8" width="136" height="92" preserveAspectRatio="xMidYMid slice" clipPath={`url(#km-car-${index})`} /></>
          : <><rect x="56" y="30" width="88" height="70" rx="9" fill="#D9A05B" /><path d="M56 54h88M100 30v24" stroke="#B57D3D" strokeWidth="6" /></>}
      </g>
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
  return Place ? <svg className="km-svg" viewBox="0 0 300 260" aria-hidden="true"><Place /></svg> : <CarArt id={id} index={0} thumb={thumb} />;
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

const TAB_ART = {
  animals: () => <Head kind="cow" x={5} y={-2} size={90} />,
  rides: () => <>
    <path d="M8 20h52M8 32h52M16 20v12M29 20v12M42 20v12" stroke="#F2D9A8" strokeWidth="5" strokeLinecap="round" />
    <path d="M4 38h58v32H4z" fill="#E2574A" /><path d="M62 24h18q5 0 7 5l9 21v20H62z" fill="#E2574A" />
    <path d="M70 32h9q2 0 3 2l6 15H70z" fill="#CDEBF5" /><path d="M4 53h58v7H4z" fill="#FFF3DF" /><rect x="66" y="15" width="13" height="10" rx="4" fill="#4FA9D8" />
    <rect x="1" y="66" width="97" height="9" rx="4" fill="#B64E57" />
    {[24, 76].map((x) => <g key={x}><circle cx={x} cy="75" r="13" fill="#4B3A33" /><circle cx={x} cy="75" r="6" fill="#F2D9A8" /></g>)}
  </>,
  food: () => <>
    <path d="M12 24Q48-2 88 22L54 84q-4 6-8 0z" fill="#F5BE41" /><path d="M8 28Q46-6 92 26" fill="none" stroke="#C9823F" strokeWidth="13" strokeLinecap="round" />
    <circle cx="38" cy="38" r="8" fill="#D8455B" /><circle cx="62" cy="40" r="8" fill="#D8455B" /><circle cx="50" cy="62" r="7" fill="#D8455B" /><path d="M49 30l6 5M34 54l6-3M62 56l-3 6" stroke="#5FA352" strokeWidth="5" strokeLinecap="round" />
  </>,
  splash: () => <>
    <path d="M14 48q-3-12 8-10 12 5 21 1-5-29 19-29 22 1 18 24 9 33-21 36H35Q16 66 14 48z" fill="#F7CB45" /><path d="M80 25l17 7-17 8z" fill="#EF8A3C" /><circle cx="68" cy="26" r="4.4" fill={INK} />
    <path d="M30 50q14 12 28 0" fill="none" stroke="#DDA92A" strokeWidth="5" strokeLinecap="round" />
    <path d="M2 68q12-10 24 0t24 0 24 0 24 0v12q0 8-8 8H10q-8 0-8-8z" fill="#4FA9D8" /><g fill="#D5F3F8" stroke="#fff" strokeWidth="3"><circle cx="15" cy="20" r="9" /><circle cx="33" cy="9" r="5" /></g>
  </>,
  toys: () => <>
    <rect x="6" y="50" width="38" height="36" rx="6" fill="#4FA9D8" /><rect x="48" y="50" width="46" height="36" rx="6" fill="#7FB069" /><path d="M10 48 28 14q2-4 4 0l18 34z" fill="#EE6C5E" stroke="#EE6C5E" strokeWidth="4" strokeLinejoin="round" />
    <circle cx="25" cy="68" r="8" fill="#fff" opacity="0.8" /><path d="M61 86V72a10 10 0 0 1 20 0v14z" fill="#fff" opacity="0.8" /><Ball x={74} y={31} r={18} fill="#F5BE41" />
  </>,
};

export function TabArt({id}) {
  const Art = TAB_ART[id];
  return <svg className="km-svg" viewBox="0 0 100 90" aria-hidden="true"><Art /></svg>;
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

export function CloudArt() {
  return <svg className="km-svg" viewBox="0 0 160 90" aria-hidden="true"><path d="M36 80q-30 0-30-24 0-22 26-22Q40 8 70 10q24 2 30 24 14-10 28 0 12 8 8 20 18 2 16 14-2 12-20 12z" fill="#fff" /><Eyes x={78} y={48} gap={13} r={4} /><path d="M72 58q6 5 12 0" stroke={INK} strokeWidth="2.8" strokeLinecap="round" fill="none" /></svg>;
}

export function SunMoonArt({night}) {
  return night
    ? <svg className="km-svg" viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="52" fill="#FFF1BF" opacity="0.18" /><circle cx="60" cy="60" r="38" fill="#FBE59A" /><circle cx="76" cy="44" r="6" fill="#EBCB72" /><circle cx="46" cy="82" r="5" fill="#EBCB72" /><path d="M42 58q5 5 10 0M66 58q5 5 10 0M52 70q7 6 14 0" fill="none" stroke="#8A6A34" strokeWidth="3" strokeLinecap="round" /></svg>
    : <svg className="km-svg" viewBox="0 0 120 120" aria-hidden="true"><g className="km-rays" stroke="#FBC94A" strokeWidth="8" strokeLinecap="round"><circle cx="60" cy="60" r="56" fill="none" stroke="none" />{[0, 45, 90, 135, 180, 225, 270, 315].map((turn) => <path key={turn} d="M60 4v11" transform={`rotate(${turn} 60 60)`} />)}</g><circle cx="60" cy="60" r="35" fill="#FDD35B" /><circle cx="48" cy="56" r="4.4" fill="#8A5A24" /><circle cx="72" cy="56" r="4.4" fill="#8A5A24" /><path d="M49 68q11 10 22 0" fill="none" stroke="#8A5A24" strokeWidth="3.6" strokeLinecap="round" /><circle cx="39" cy="66" r="5" fill="#F79C5A" opacity="0.6" /><circle cx="81" cy="66" r="5" fill="#F79C5A" opacity="0.6" /></svg>;
}
