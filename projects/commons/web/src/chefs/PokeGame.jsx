import { useEffect, useMemo, useRef, useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import AlarmLink from './AlarmLink.jsx';
import PixelStage from './PixelStage.jsx';
import { load, save } from './cooks.js';
import { estimate, layersAt } from './poke.js';
import { fmtDepth, stepValue, toC, toF } from '../sousvide/SousVideApp.jsx';
import { Burst, Sprite } from '../sousvide/Sprites.jsx';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';
import './poke.css';

// A cook as a little game: say how thick it is, put it in, and poke it with a thermometer when it
// asks. The plan is only a guess until the first poke; after that, poke.js knows which cook this is.
const EIGHTH_MM = 25.4 / 8;
const FINGER_MM = 19;
const FORGET_MS = 6 * 3600e3; // a cook nobody ended
const REST_MIN = 5;
const SHOUT_S = 8; // how long FLIP! stays up
const AURA_KEY = 'chefs.aura';

const two = (n) => String(n).padStart(2, '0');
const countdown = (minutes) => { const s = Math.max(0, Math.ceil(minutes * 60)); return `${Math.floor(s / 60)}:${two(s % 60)}`; };
// The pixel font has no fraction glyphs, so ⅝ is written 5/8.
const digits = (text) => text.replace(/[¼½¾⅛⅜⅝⅞]/g, (glyph) => glyph.normalize('NFKD').replace('⁄', '/'));
const pick = (lines, minute) => lines[Math.floor(Math.max(0, minute) * 2) % lines.length];
const signed = (n) => `${n < 0 ? '−' : '+'}${Math.abs(n).toLocaleString('en-US')}`;
// Full marks within 2°F over, then a hundred off for each degree. It can go negative.
export const auraFor = (endF, doneF) => 1000 - 100 * Math.max(0, endF - doneF - 2);

// What the food says about the number on the dial, before you commit to it. `checking` is the last
// look, after the rest, where the only question is whether it's done.
export function vibe(f, { pullF, okF, doneF }, checking) {
  if (checking) {
    if (f < okF) return 'not him yet. back in';
    const aura = auraFor(f, doneF);
    return aura >= 800 ? 'HE’S HIM' : aura >= 0 ? 'bit crispy. still a W' : 'bro got COOKED cooked';
  }
  const over = f - pullF;
  if (over > 10) return 'TOO HIM. GET ME OUT';
  if (over >= 0) return 'I’M HIM. get me out';
  if (over >= -12) return 'lowkey almost him';
  return over >= -45 ? 'mid. let me cook' : 'NPC temp. still raw';
}
const size = (mm, { min, max }) => { // how the food feels about its thickness
  const share = (mm - min) / (max - min);
  return share < 0.2 ? 'paper thin. it’s over' : share < 0.4 ? 'slim but deadly' : share < 0.75 ? 'squish me' : share < 1 ? 'kinda thicc ngl' : 'ABSOLUTE UNIT';
};
const BOOPS = ['ow', 'bro??', 'stop that', 'that’s crazy', 'i’m telling the cat', 'personal space??', 'ok it kinda tickles', 'touch grass', 'aura thief'];
const boopLine = (n) => (n % 10 === 7 && Math.floor(n / 10) === 6 ? 'SIX SEVENNN' : n % 25 === 0 ? `${n} boops. seek help` : BOOPS[n % BOOPS.length]);

// Noises need an AudioContext made on a tap, so each tap that matters wakes it.
let audio = null;
function wakeAudio() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  try { audio ??= Audio ? new Audio() : null; audio?.resume?.(); } catch { /* quiet, then */ }
}
function boom() { // the dramatic one
  navigator.vibrate?.(400);
  if (audio?.state !== 'running') return;
  const at = audio.currentTime;
  const tone = audio.createOscillator();
  const volume = audio.createGain();
  tone.type = 'triangle';
  tone.frequency.setValueAtTime(150, at);
  tone.frequency.exponentialRampToValueAtTime(38, at + 0.5);
  volume.gain.setValueAtTime(0.7, at);
  volume.gain.exponentialRampToValueAtTime(0.001, at + 1.1);
  tone.connect(volume).connect(audio.destination);
  tone.start(at);
  tone.stop(at + 1.15);
}
function squeak(times = 1, pitch = 520, buzz = 200) {
  navigator.vibrate?.(Array.from({ length: times * 2 - 1 }, (_, i) => (i % 2 ? 120 : buzz)));
  if (audio?.state !== 'running') return;
  for (let i = 0; i < times; i++) {
    const at = audio.currentTime + i * 0.28;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.setValueAtTime(pitch, at);
    tone.frequency.exponentialRampToValueAtTime(pitch * 2.4, at + 0.12);
    volume.gain.setValueAtTime(0.25, at);
    volume.gain.exponentialRampToValueAtTime(0.001, at + 0.22);
    tone.connect(volume).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.24);
  }
}

// The time, once a second, and the screen kept on, while something is cooking.
function useKitchenClock(on) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return undefined;
    let lock = null;
    let gone = false;
    const hold = async () => {
      setNow(Date.now());
      if (document.visibilityState !== 'visible') return;
      try {
        const next = await navigator.wakeLock?.request('screen');
        if (gone) next?.release(); else lock = next;
      } catch { /* not allowed or not supported */ }
    };
    hold();
    const timer = setInterval(() => setNow(Date.now()), 1000);
    document.addEventListener('visibilitychange', hold);
    return () => { gone = true; lock?.release(); clearInterval(timer); document.removeEventListener('visibilitychange', hold); };
  }, [on]);
  return now;
}

function Stage({ food, scene, bubble, drag, mood = 'idle', mm, layers, reading, shake, children }) {
  const [boops, setBoops] = useState(0);
  const [hurt, setHurt] = useState(false);
  useEffect(() => {
    if (!hurt) return undefined;
    const timer = setTimeout(() => setHurt(false), 1500);
    return () => clearTimeout(timer);
  }, [hurt, boops]);
  const from = useRef(null);
  const down = (event) => {
    setBoops(boops + 1);
    setHurt(!drag);
    if (!drag) return;
    from.current = { y: event.clientY, mm };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const move = (event) => { if (drag && from.current) drag(from.current.mm + (from.current.y - event.clientY) / 4); };
  const up = () => {
    from.current = null;
    wakeAudio();
    squeak(1, 420 + (boops % 12) * 60, 30); // higher with every boop
  };
  return (
    <div className={`pk-stage${shake ? ' is-shaking' : ''}`} data-drag={drag ? '' : undefined}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { from.current = null; }}>
      <PixelStage food={food} scene={scene} mood={mood} mm={mm} layers={layers} reading={reading} bump={boops} />
      <p className="pk-bubble" aria-hidden="true">{hurt ? boopLine(boops) : bubble}</p>
      {hurt && <b className="pk-boops" key={boops} aria-hidden="true">boop ×{boops}</b>}
      {children}
    </div>
  );
}

function Dial({ f, setF, where, still, onPoke, onBack }) {
  const step = (d) => setF(Math.min(180, Math.max(30, f + d)));
  return (
    <div className="pk-dial">
      <p className="pk-sub">{where}</p>
      <div className="pk-dial__row">
        <button type="button" className="sv-key pk-round" aria-label="1 degree less" onClick={() => step(-1)}>−</button>
        <b className="pk-dial__value">{f}°</b>
        <button type="button" className="sv-key pk-round" aria-label="1 degree more" onClick={() => step(1)}>+</button>
      </div>
      <input type="range" className="cc-range" min="30" max="180" value={f} aria-label="Thermometer reading, °F"
        onChange={(event) => setF(Number(event.target.value))} />
      <button type="button" className="sv-key sv-key--go pk-go" onClick={() => onPoke(f)}>It says {f}°F</button>
      <div className="pk-links">
        {still && <button type="button" onClick={() => onPoke(29)}>It’s still frozen</button>}
        {onBack && <button type="button" onClick={onBack}>Not yet</button>}
      </div>
    </div>
  );
}

function Setup({ game, form, setForm, onStart }) {
  const { mm } = form;
  const { pullF, minutes } = useMemo(() => game.plan(form), [game, form]);
  const set = (next) => setForm({ ...form, mm: stepValue(next, 0, { ...game.size, fine: EIGHTH_MM }) });
  const halves = Math.max(1, Math.round(mm / FINGER_MM * 2));
  return (
    <>
      <p className="pk-say">How thicc?</p>
      <Stage food={game.food} scene="set" bubble={size(mm, game.size)} mm={mm} layers={game.raw} drag={set} />
      <div className="pk-size">
        <button type="button" className="sv-key pk-round" aria-label="Thinner" onClick={() => set(mm - EIGHTH_MM)}>−</button>
        <output><b>{digits(fmtDepth(mm))}</b><small>about {[Math.floor(halves / 2) || '', halves % 2 ? '1/2' : ''].filter(Boolean).join(' ')} finger{halves > 2 ? 's' : ''}</small></output>
        <button type="button" className="sv-key pk-round" aria-label="Thicker" onClick={() => set(mm + EIGHTH_MM)}>+</button>
      </div>
      <game.Choices form={form} setForm={setForm} />
      <p className="pk-sub">{game.heat(form)}. Out at {pullF}°F{minutes ? `, about ${Math.round(minutes)} min` : ''}.</p>
      <button type="button" className="sv-key sv-key--go pk-go" onClick={onStart}>{game.start}</button>
    </>
  );
}

function Window({ minute, guess }) {
  const end = Math.max(guess.high, minute) * 1.15;
  const at = (m) => `${Math.min(100, m / end * 100)}%`;
  return (
    <div className="pk-window" role="img" aria-label={`Probably ready between ${Math.round(guess.low)} and ${Math.round(guess.high)} minutes in`}>
      <i className="pk-window__guess" style={{ left: at(guess.low), width: `${Math.max(3, (guess.high - guess.low) / end * 100)}%` }} />
      <i className="pk-window__now" style={{ width: at(minute) }} />
    </div>
  );
}

export default function PokeGame({ game }) {
  const formKey = `chefs.${game.id}`;
  const cookKey = `${formKey}.cook`;
  const [form, setFormState] = useState(() => game.clean({ ...game.form, ...load(formKey, {}) }));
  const [cook, setCookState] = useState(() => {
    const saved = load(cookKey);
    return saved?.form && Date.now() - saved.startedAt < FORGET_MS ? saved : null;
  });
  const [asking, setAsking] = useState(false);
  const [dialed, setDialed] = useState(null); // what the thermometer dial was moved to, if it was
  const setForm = (next) => { setFormState(next); save(formKey, next); };
  const setCook = (next) => { setCookState(next); save(cookKey, next); setAsking(false); setDialed(null); };
  const now = useKitchenClock(Boolean(cook) && !cook.end);
  const minute = cook ? Math.max(0, (now - cook.startedAt) / 60e3) : 0;

  const cooking = cook?.form;
  const plan = useMemo(() => cooking && game.plan(cooking), [game, cooking]);
  const curves = useMemo(() => (cooking ? game.curves(cooking) : null), [game, cooking]);
  const pokes = cook?.pokes;
  const guess = useMemo(() => curves && estimate(curves, pokes, toC(plan.pullF)), [curves, pokes, plan]);

  const heating = cook && !cook.end && cook.restAt == null;
  const restLeft = cook?.restAt != null ? cook.restAt + REST_MIN - minute : null;
  const due = cook && !cook.end && (heating ? minute >= cook.next : restLeft <= 0);
  const poking = due || asking;
  const cue = heating && !cook.again ? game.cue?.(cooking, minute * 60) : null;
  const shout = cue?.last && minute * 60 - cue.last.at < SHOUT_S ? cue.last.text : null;

  // Each thing to do makes a noise once. A page opened later stays quiet until the next one.
  const call = cook && !cook.end ? `${cue?.last?.at ?? 0}:${cook.pokes.length}:${due}` : null;
  const called = useRef(call);
  useEffect(() => {
    if (call && called.current && call !== called.current) squeak(due ? 3 : 1);
    called.current = call;
  }, [call, due]);

  const start = () => {
    wakeAudio();
    const first = game.curves(form);
    const next = first ? Math.max(2, Math.round(estimate(first, [], toC(game.plan(form).pullF)).low * game.firstPoke)) : game.blindPoke;
    setCook({ form, startedAt: Date.now(), pokes: [], next });
  };
  const poke = (f) => {
    wakeAudio();
    const at = Math.max(0, (Date.now() - cook.startedAt) / 60e3);
    const { undo: _, ...before } = cook;
    const base = { ...before, undo: before };
    const { pullF, doneF, okF } = plan;
    if (cook.restAt != null || cook.again) {
      if (f < okF) return setCook({ ...base, restAt: null, again: true, lastF: f, next: at + game.againMin });
      const aura = auraFor(f, doneF);
      save(AURA_KEY, load(AURA_KEY, 0) + aura);
      boom();
      return setCook({ ...base, end: { f, aura } });
    }
    if (f >= pullF) { boom(); return setCook({ ...base, lastF: f, restAt: at }); }
    const readings = [...cook.pokes, [at, toC(f)]];
    const fresh = curves && estimate(curves, readings, toC(pullF));
    const wait = fresh && !fresh.odd ? fresh.low - at : blindWait(readings, toC(pullF));
    return setCook({ ...base, lastF: f, pokes: readings, next: at + Math.max(1, wait) });
  };
  const undo = () => {
    if (cook.end) save(AURA_KEY, load(AURA_KEY, 0) - cook.end.aura);
    setCook({ ...cook.undo, next: Math.max(cook.undo.next, 0) });
  };

  const known = guess && !guess.odd && !cook.again;
  const left = known ? Math.max(0, Math.round(guess.likely - minute)) : null;
  const layers = !cook ? game.raw : guess ? layersAt(guess.curve, cook.restAt ?? minute) : game.raw;
  const nowF = Math.round(toF(layers[0]));
  const mmOf = cooking?.mm;
  const warning = game.warn(cooking ?? form);
  const checking = Boolean(cook && (cook.restAt != null || cook.again));
  const dialF = dialed ?? (!cook ? null : cook.restAt != null ? plan.doneF
    : guess && !cook.again ? Math.min(plan.pullF, Math.max(30, nowF)) : cook.lastF ?? plan.pullF - 30);
  const says = dialed == null ? 'temp me. NOW' : vibe(dialed, plan, checking);

  let screen;
  if (!cook) {
    screen = <Setup game={game} form={form} setForm={setForm} onStart={start} />;
  } else if (cook.end) {
    const { f, aura } = cook.end;
    screen = (
      <>
        <p className="pk-say" role="status">{aura >= 800 ? 'Perfect. W cook' : aura >= 0 ? 'Kinda overcooked' : 'L. Bro got cooked'}</p>
        <Stage food={game.food} scene="end" mood="cool" mm={mmOf} layers={layers}
          bubble={aura >= 800 ? 'absolute cinema' : aura >= 0 ? 'still ate tho' : 'negative aura moment'}>{aura >= 0 && <Burst />}</Stage>
        <p className="pk-aura"><Sprite name="trophy" scale={4} /><b>{signed(aura)} aura</b><small>{f}°F · {signed(load(AURA_KEY, 0))} all time</small></p>
        <button type="button" className="sv-key sv-key--go pk-go" onClick={() => setCook(null)}>Run it back</button>
      </>
    );
  } else if (cook.restAt != null) {
    screen = (
      <>
        <p className="pk-say" role="status">{due ? 'Last temp check!' : 'Take it out!'}</p>
        <Stage food={game.food} scene="rest" mood={due ? 'shock' : 'idle'} mm={mmOf} layers={layers} reading={due ? dialF : null}
          bubble={!due ? 'shhh. aura farming' : dialed == null ? 'do it. for the plot' : says} />
        {due ? <Dial f={dialF} setF={setDialed} where={game.where(cooking)} onPoke={poke} />
          : <><p className="pk-sub">Let it rest</p><p className="pk-count">{countdown(restLeft)}</p></>}
      </>
    );
  } else {
    const wait = Math.max(0, cook.next - minute);
    const title = shout ?? (poking ? 'Temp check!' : cook.again ? 'Back in!'
      : left == null ? 'Let him cook' : left ? `About ${left} min` : 'Any second now');
    const near = known && left <= 3;
    const bubble = poking ? says : shout ? game.lines.flip : cook.again ? 'bro is NOT cooked' : guess?.odd ? 'sus number. tip in the middle?'
      : left === 6 || left === 7 ? 'six sevennn' : pick(near ? game.lines.near : game.lines.raw, minute);
    const moments = [{ at: cook.next, label: `Temp check the ${game.food}. Out at ${plan.pullF}°F` },
      ...(known && guess.likely > cook.next + 1 ? [{ at: guess.likely, label: `The ${game.food} is probably at ${plan.pullF}°F. Temp check` }] : [])];
    screen = (
      <>
        <p className={`pk-say${shout ? ' is-shout' : ''}`} role="status">{title}</p>
        <Stage food={game.food} scene={game.scene(cooking, minute * 60)} mood={poking ? 'shock' : 'idle'} mm={mmOf} layers={layers} bubble={bubble}
          reading={poking ? dialF : null} shake={Boolean(shout)} />
        {cue?.next && <p className="pk-cue">{cue.next.text} in <b>{countdown(cue.next.at / 60 - minute)}</b></p>}
        {poking ? <Dial f={dialF} setF={setDialed} where={game.where(cooking)}
          still={game.frozen && !cook.again} onPoke={poke} onBack={due ? () => setCook({ ...cook, next: minute + 1 }) : () => { setAsking(false); setDialed(null); }} />
          : (
            <>
              {known && <Window minute={minute} guess={guess} />}
              <p className="pk-sub">Temp check in {countdown(wait)}. Out at {cook.again ? plan.okF : plan.pullF}°F.</p>
              <button type="button" className="sv-key sv-key--go pk-go" onClick={() => { wakeAudio(); setAsking(true); }}><Sprite name="gauge" scale={2} />Temp check</button>
              <AlarmLink startedAt={cook.startedAt} moments={moments} early={0}>Ping my phone</AlarmLink>
            </>
          )}
      </>
    );
  }
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main pk">
        <h1 className="pk-name">{game.name}</h1>
        {screen}
        {cook && <div className="pk-links">
          {cook.undo && <button type="button" onClick={undo}>Undo</button>}
          {!cook.end && <button type="button" onClick={() => setCook(null)}>Stop cooking</button>}
        </div>}
        {!cook?.end && <details className="pk-more">
          <summary>{warning && <Sprite name="warning" scale={2} />}{warning ?? 'Prep and safety'}</summary>
          <game.Help form={cooking ?? form} />
        </details>}
      </main>
    </div>
  );
}

// With nothing to compare against, follow the line through the last two pokes.
function blindWait(pokes, goalC) {
  const [[m0, c0], [m1, c1]] = pokes.length > 1 ? pokes.slice(-2) : [[0, 0], [0, 0]];
  const rate = (c1 - c0) / (m1 - m0);
  return rate > 0 ? Math.min(8, Math.max(2, 0.8 * (goalC - c1) / rate)) : 4;
}
