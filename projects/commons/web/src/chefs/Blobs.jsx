// The food, as round puffy characters drawn as an X-ray: each ring is one layer's temperature,
// center first, so you watch the heat move in.
const mix = (stops) => (c) => {
  const i = Math.max(1, stops.findIndex(([at]) => c <= at));
  const [[lo, a], [hi, b]] = c >= stops.at(-1)[0] ? [stops.at(-2), stops.at(-1)] : [stops[i - 1], stops[i]];
  const t = Math.min(1, Math.max(0, (c - lo) / (hi - lo)));
  return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * t)).join(' ')})`;
};
const fishColor = mix([[4, [255, 150, 172]], [35, [255, 181, 178]], [50, [255, 217, 203]], [60, [255, 248, 234]],
  [80, [255, 226, 163]], [100, [242, 172, 84]]]);
const steakColor = mix([[-18, [168, 220, 255]], [-3, [186, 202, 246]], [-1, [214, 74, 112]], [30, [222, 62, 96]],
  [50, [240, 110, 128]], [57, [246, 158, 154]], [63, [218, 168, 146]], [72, [186, 140, 110]], [100, [130, 80, 50]]]);

function Rings({ layers, color, cx, cy, rx, ry }) {
  return layers.map((c, i) => ({ c, size: (i + 1) / layers.length })).reverse()
    .map(({ c, size }) => <ellipse key={size} cx={cx} cy={cy} rx={rx * size} ry={ry * size} fill={color(c)} />);
}

function Face({ x, y, mood }) {
  const eyes = [x - 15, x + 15];
  return (
    <g>
      {[x - 32, x + 32].map((cx) => <ellipse key={cx} cx={cx} cy={y + 15} rx="9" ry="5.5" fill="#ff5f93" opacity=".55" />)}
      {mood === 'cool' ? (
        <g className="pk-shades">
          <path d={`M${x - 36} ${y - 11}H${x + 36}V${y - 3}Q${x + 33} ${y + 11} ${x + 18} ${y + 11}Q${x + 5} ${y + 11} ${x + 2} ${y - 2}H${x - 2}Q${x - 5} ${y + 11} ${x - 18} ${y + 11}Q${x - 33} ${y + 11} ${x - 36} ${y - 3}Z`} fill="#241433" />
          <path d={`M${x - 28} ${y - 6}l9 0l-6 11z M${x + 9} ${y - 6}l9 0l-6 11z`} fill="#fff" opacity=".45" />
        </g>
      ) : eyes.map((cx, side) => (mood === 'shock'
        ? <path key={cx} d={side ? `M${cx + 7} ${y - 8}l-12 8l12 8` : `M${cx - 7} ${y - 8}l12 8l-12 8`} className="pk-ink" />
        : <g key={cx} className="pk-eye">
          <ellipse cx={cx} cy={y} rx="7.5" ry="13" fill="#2c1638" />
          <ellipse cx={cx} cy={y + 7} rx="5" ry="5" fill="#4f7cff" />
          <ellipse cx={cx - 1} cy={y - 6} rx="3.8" ry="5" fill="#fff" />
        </g>))}
      {mood === 'shock' ? <ellipse cx={x} cy={y + 20} rx="6" ry="8" fill="#7d1f45" />
        : <path d={`M${x - 7} ${y + 15}q7 9 14 0`} className="pk-ink" fill={mood === 'cool' ? 'none' : '#ff5f7e'} />}
    </g>
  );
}

const Shoe = ({ x, y }) => (
  <g>
    <path d={`M${x - 12} ${y}q0 -15 12 -15q6 0 9 7q14 0 15 11z`} fill="#39b8ff" className="pk-line" />
    <path d={`M${x - 13} ${y}h38q0 8 -7 8h-25q-6 0 -6 -8z`} fill="#fff" className="pk-line" />
  </g>
);

const Thermometer = ({ x, y }) => (
  <g className="pk-thermometer">
    <rect x={x - 3} y="12" width="6" height={y - 12} rx="3" fill="#eef4ff" className="pk-line" />
    <rect x={x - 17} y="0" width="34" height="22" rx="9" fill="#ffd23f" className="pk-line" />
  </g>
);

// Half the height on screen, from a thickness in mm. Exaggerated, so an eighth of an inch shows.
const tall = (mm) => 30 + mm * 0.75;

export function FishBlob({ mm, layers, mood }) {
  const ry = tall(mm);
  const cy = 172 - ry;
  return (
    <svg viewBox="0 0 260 192" role="img" aria-label="A round fish in sneakers">
      <Shoe x={96} y={178} /><Shoe x={148} y={178} />
      <g className="pk-tail">
        <ellipse cx="38" cy={cy - 19} rx="28" ry="16" transform={`rotate(32 38 ${cy - 19})`} fill="#ff8f6b" className="pk-line" />
        <ellipse cx="38" cy={cy + 19} rx="28" ry="16" transform={`rotate(-32 38 ${cy + 19})`} fill="#ff8f6b" className="pk-line" />
      </g>
      <path d={`M98 ${cy - ry + 10}q16 -34 52 -14q4 10 -4 16z`} fill="#ff8f6b" className="pk-line" />
      <ellipse cx="132" cy={cy} rx="84" ry={ry} className="pk-line" fill="#fff" />
      <Rings layers={layers} color={fishColor} cx={132} cy={cy} rx={82} ry={ry - 2} />
      <ellipse cx="94" cy={cy + ry * 0.35} rx="19" ry="11" transform={`rotate(24 94 ${cy + ry * 0.35})`} fill="#ff8f6b" className="pk-line" />
      <Face x={162} y={cy - ry * 0.12} mood={mood} />
      {mood === 'shock' && <Thermometer x={120} y={cy} />}
    </svg>
  );
}

export function SteakBlob({ mm, layers, mood }) {
  const ry = tall(mm);
  const cy = 172 - ry;
  const icy = layers[0] < -1;
  return (
    <svg viewBox="0 0 260 192" role="img" aria-label={icy ? 'A round steak in sneakers, still frozen inside' : 'A round steak in sneakers'}
      className={icy && mood !== 'shock' ? 'is-cold' : undefined}>
      <Shoe x={104} y={178} /><Shoe x={144} y={178} />
      <ellipse cx="46" cy={cy + 10} rx="17" ry="11" transform={`rotate(-28 46 ${cy + 10})`} fill="#ffe9cf" className="pk-line" />
      <ellipse cx="214" cy={cy + 10} rx="17" ry="11" transform={`rotate(28 214 ${cy + 10})`} fill="#ffe9cf" className="pk-line" />
      <ellipse cx="130" cy={cy} rx="88" ry={ry} fill="#ffe9cf" className="pk-line" />
      <Rings layers={layers} color={steakColor} cx={130} cy={cy} rx={79} ry={ry - 7} />
      <path d={`M72 ${cy - 6}q12 -8 20 2t18 -2M158 ${cy + ry * 0.5}q10 -8 18 0t16 -4`} stroke="#ffe9cf" strokeWidth="4" strokeLinecap="round" fill="none" opacity=".7" />
      {icy && <path d={`M70 ${cy - ry * 0.55}l6 -14l8 12zM182 ${cy - ry * 0.6}l9 -13l5 15zM124 ${cy - ry + 3}l8 -15l8 15z`} fill="#dff4ff" className="pk-line" />}
      <Face x={130} y={cy - ry * 0.08} mood={mood} />
      {mood === 'shock' && <Thermometer x={92} y={cy} />}
    </svg>
  );
}
