import AlarmLink from './AlarmLink.jsx';
import Doneness from './Doneness.jsx';
import { Evidence } from './Evidence.jsx';
import React, { Suspense, use, useDeferredValue, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import { calculateForecast, calculatePlan, calculateTuning } from './calculations.js';
import { useCommonsIdentity } from '../components/commonsIdentity.js';
import { COOKS_KEY, forgetCooks, importCooks, keepCook, load, ovenKey, save, syncCooks, uploadCook } from './cooks.js';
import { CALIBRATION_KEY, LiveForecast, Segmented, Stepper, fmtDepth, fmtF, fmtMinutes, shade, stepValue, toC, toF } from '../sousvide/SousVideApp.jsx';
import { disconnect, offProbe, readProbe, subscribeProbe, canBluetooth, connectBluetooth, reconnectBluetooth } from '../sousvide/probe.js';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';

// Oven roasting: reverse sear for a steak, a plain roast for a joint. The planner
// (projects/commons/backend/chefs/roast.py) says when to pull and how far the rest carries the
// center; a thermometer left in logs the cook, and finished cooks tune this oven.
const FORM_KEY = 'chefs.roast';
const COOK_KEY = 'chefs.roast.cook';
const OVEN_KEY = 'chefs.roast.oven';
const DEFAULT_ALPHA = 1.2;
const fittedAlpha = (entry, alpha) => entry ? entry.alpha ?? DEFAULT_ALPHA : alpha;
const MM_PER_IN = 25.4;
// From here the planner's times run far too long (roast.WET_SURFACE_C): 186 minutes for a 7 lb rib roast
// at 325°F that published charts put near 105. So no time, chart or alarm is shown.
const HOT_OVEN_F = 300;
const DANGER_C = 54.4; // model.DANGER_C and DANGER_HOURS
const DANGER_HOURS = 4;
const G_PER_LB = 453.592;

export const METHODS = [
  { key: 'reverse_sear', name: 'Reverse sear', what: 'Low oven, then a hard sear' },
  { key: 'roast', name: 'Roast', what: 'Oven, then a rest' },
];
const SHAPES = [{ key: 'slab', name: 'Steak' }, { key: 'cylinder', name: 'Roast' }];
const OVENS_F = { reverse_sear: [200, 225, 250, 275], roast: [250, 325, 350, 400, 450] };
const STARTS = [{ c: 4, name: 'Fridge' }, { c: 12, name: 'Out an hour' }];
const DEFAULT = { method: 'reverse_sear', shape: 'slab', mm: 51, lb: 1.3, target: 54.5, ovenF: 250, fan: false, start: 4 };
const SHAPE_DEFAULT = { slab: { mm: 51, lb: 1.3 }, cylinder: { mm: 127, lb: 6 } };
const tile = (name, sub) => <><b>{name}</b>{sub && <small>{sub}</small>}</>;

export const queryOf = (form, ovenH, alpha) => new URLSearchParams({
  method: form.method, shape: form.shape, thickness_mm: String(Math.round(form.mm)), start_c: String(form.start),
  target_c: String(form.target), oven_c: String(Math.round(toC(form.ovenF))), fan: String(form.fan),
  weight_g: String(Math.round(form.lb * G_PER_LB)),
  ...(ovenH ? { h: String(ovenH) } : {}),
  ...(alpha != null && { alpha: String(alpha) }),
}).toString();

// One request per plan, read with use(); see sousvide planFor for why a settled
// promise records its result and a failure stays until another plan is asked for.
const plans = new Map();
export function forgetPlans() { plans.clear(); }
function planFor(query) {
  let promise = plans.get(query);
  if (!promise) {
    promise = calculatePlan(query);
    promise.then((value) => { promise.status = 'fulfilled'; promise.value = value; },
      (reason) => { promise.status = 'rejected'; promise.reason = reason; });
    plans.set(query, promise);
    if (plans.size > 32) plans.delete(plans.keys().next().value);
  }
  return promise;
}

class PlanError extends React.Component {
  state = { error: null, query: this.props.query };
  static getDerivedStateFromError(error) { return { error }; }
  static getDerivedStateFromProps({ query }, state) { return query === state.query ? null : { error: null, query }; }
  render() {
    if (!this.state.error) return this.props.children;
    return <p className="cc-notice cc-notice--error" role="alert">{this.state.error.message}</p>;
  }
}

// The running cook's readings, an external store: the probe and the taps both write it.
let cookState = load(COOK_KEY);
const cookListeners = new Set();
function writeCook(next) {
  cookState = next;
  save(COOK_KEY, next);
  cookListeners.forEach((l) => l());
}
const subscribeCook = (l) => { cookListeners.add(l); return () => cookListeners.delete(l); };
const readCook = () => cookState;
const noCook = () => null;
// A reading at most once a minute: the fit needs the curve, not every notification.
export function addReading(f, now = Date.now()) {
  const cook = cookState;
  if (!cook) return;
  const min = Math.round((now - cook.startedAt) / 6000) / 10;
  const last = cook.readings.at(-1);
  if (last && min - last[0] < 1) return;
  writeCook({ ...cook, readings: [...cook.readings, [min, Math.round(toC(f) * 10) / 10]] });
}

// Hours the center spends below the danger line, in the oven and after.
function coldHours(trace) {
  const warm = trace.find((p) => p.core >= DANGER_C);
  return (warm ?? trace.at(-1)).min / 60;
}

function Answer({ query, form, stale }) {
  const plan = use(planFor(query));
  const hot = form.ovenF >= HOT_OVEN_F;
  const cold = coldHours(plan.trace);
  const reverse = form.method === 'reverse_sear';
  return (
    <section className={`sv-answer ch-answer${stale ? ' is-stale' : ''}`} aria-label="Plan">
      {!plan.reached && <p className="cc-notice cc-notice--error" role="alert">
        This oven doesn’t get the center there within 12 hours. Turn it up.</p>}
      <p className="ch-pull"><span className="cc-label">Pull it out at</span><b>{fmtF(plan.pull_c)}</b>
        <small>{hot ? 'We can’t time an oven this hot yet. Watch the thermometer, not the clock.'
          : `after about ${fmtMinutes(plan.minutes)} at ${form.ovenF}°F`}</small></p>
      {!hot && cold > DANGER_HOURS && <p className="cc-notice cc-notice--error" role="alert">The center
        stays below 130°F for about {cold.toFixed(1)} hours. Keep that under {DANGER_HOURS}: use a thinner roast or a hotter oven.</p>}
      <ol className="ch-steps">
        <li>Oven at {Math.round(toF(plan.oven_c))}°F{form.fan ? ', fan on' : ''}. Meat on a rack, thermometer in the
          center of the thickest part.</li>
        <li>Pull it at {fmtF(plan.pull_c)} on the thermometer{!hot && `, about ${fmtMinutes(plan.minutes)} in`}.</li>
        {reverse && <li>Sear hard, about a minute a side, in a smoking pan.</li>}
        <li>Rest {fmtMinutes(Math.max(5, plan.peak_after_min))}: the center climbs {Math.round(plan.carryover_c * 1.8)}°F
          to {fmtF(plan.peak_c)}.</li>
      </ol>
      <Evidence personalized={new URLSearchParams(query).has('h')} lowOven={form.ovenF < 325}>
        <p>Hotter outer layers keep warming the center after you pull the meat.
          {reverse && ' The estimate includes a minute of searing per side.'}
          {' '}We work back from the predicted peak to find the earliest pull{plan.reached ? '.' : ', but this plan falls short.'}</p>
        <p>Use a thermometer to check the center. Oven tuning adjusts heating speed. Carryover still depends on
          the surface temperature{reverse && ' and pan contact'}.</p>
      </Evidence>
      {!hot && <>
        <Chart trace={plan.trace} target={form.target} />
        <Slice profile={plan.profile} gray={plan.gray_mm} />
        <Sweep rows={plan.sweep.filter((row) => toF(row.oven_c) < HOT_OVEN_F - 1)} chosen={plan.oven_c} />
      </>}
    </section>
  );
}

function Chart({ trace, target }) {
  const W = 360, H = 180, PAD = { top: 10, right: 8, bottom: 24, left: 34 };
  const tmax = trace.at(-1).min;
  const fs = trace.flatMap((p) => [toF(p.core), toF(Math.min(p.surface, 100))]);
  const lo = Math.min(...fs), hi = Math.max(...fs, toF(target) + 4);
  const x = (m) => PAD.left + (m / tmax) * (W - PAD.left - PAD.right);
  const y = (f) => H - PAD.bottom - ((f - lo) / (hi - lo)) * (H - PAD.top - PAD.bottom);
  const line = (key) => trace.map((p) => `${x(p.min).toFixed(1)},${y(toF(Math.min(p[key], 100))).toFixed(1)}`).join(' ');
  const pulled = trace.filter((p) => p.phase === 'oven').at(-1).min;
  return (
    <figure className="sv-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Center and surface temperature through the cook">
        <rect className="ch-oven" x={PAD.left} y={PAD.top} width={x(pulled) - PAD.left} height={H - PAD.top - PAD.bottom} />
        <line className="sv-target" x1={PAD.left} x2={W - PAD.right} y1={y(toF(target))} y2={y(toF(target))} />
        <text className="sv-axis" x={PAD.left - 4} y={y(toF(target)) + 4} textAnchor="end">{Math.round(toF(target))}</text>
        <text className="sv-axis" x={PAD.left - 4} y={y(lo) + 4} textAnchor="end">{Math.round(lo)}</text>
        <text className="sv-axis" x={x(pulled)} y={H - 6} textAnchor="middle">{fmtMinutes(pulled)}</text>
        <polyline className="sv-line ch-line--surface" points={line('surface')} />
        <polyline className="sv-line ch-line--core" points={line('core')} />
      </svg>
      <figcaption className="sv-legend">
        <span><i className="sv-swatch ch-line--core" />Center</span>
        <span><i className="sv-swatch ch-line--surface" />Surface</span>
        <span><i className="sv-swatch ch-oven" />In the oven</span>
      </figcaption>
    </figure>
  );
}

function Slice({ profile, gray }) {
  const outer = profile.map((p) => p.peak_c);
  const row = [...outer, ...[...outer].reverse()];
  return (
    <div className="sv-slice">
      <span className="sv-slice__label"><b>Cut through</b> {gray > 0.8 ? `gray band ${fmtDepth(gray)} a side` : 'no gray band'}</span>
      <div className="sv-slice__meat" role="img" aria-label="Cross-section by how hot each layer got">
        {row.map((c, i) => <i key={i} style={{ background: shade(c) }} />)}
      </div>
    </div>
  );
}

function Sweep({ rows, chosen }) {
  return (
    <table className="ch-sweep">
      <caption className="cc-label">Other ovens, same doneness</caption>
      <thead><tr><th scope="col">Oven</th><th scope="col">Time</th><th scope="col">Pull at</th><th scope="col">Gray band</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.oven_c} className={r.oven_c === chosen ? 'is-chosen' : undefined}>
            <th scope="row">{Math.round(toF(r.oven_c))}°F</th>
            <td>{r.reached ? fmtMinutes(r.minutes) : 'over 12 h'}</td>
            <td>{fmtF(r.pull_c)}</td>
            <td>{fmtDepth(r.gray_mm)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// The cook in progress: the thermometer, readings, and the end that saves it.
function Cooking({ cook: saved, pullF, onEnd }) {
  // A cook started before hot ovens lost their times can still hold one.
  const cook = saved.form.ovenF >= HOT_OVEN_F ? { ...saved, forecast: null } : saved;
  const probe = useSyncExternalStore(subscribeProbe, readProbe, offProbe);
  const [tapF, setTapF] = useState(Math.round(toF(cook.form.start)));
  const last = cook.readings.at(-1);
  const live = probe.status === 'live';
  return (
    <section className="sv-answer ch-cooking" aria-label="Cooking">
      <p className="ch-pull"><span className="cc-label">Pull it out at</span><b>{pullF}°F</b>
        <small>{last ? `Last reading ${Math.round(toF(last[1]))}°F at ${fmtMinutes(last[0])}` : 'No readings yet'}</small></p>
      <LiveForecast key={cook.startedAt} cook={cook} readings={cook.readings} calculate={calculateForecast} />
      {cook.forecast?.reached && <AlarmLink startedAt={cook.startedAt}
        moments={[{ at: cook.forecast.minutes, label: `The meat is probably at ${pullF}°F. Check it, then pull it` }]} />}
      {live ? (
        <div className="sv-probe is-live">
          <span><span className="cc-label">Thermometer</span><b key={probe.f}>{probe.f.toFixed(1)}°F</b>
            <small>Logs a reading a minute. Rings at {pullF}°F.</small></span>
          <button type="button" className="sv-key sv-key--quiet" onClick={disconnect}>Disconnect</button>
        </div>
      ) : (
        <div className="sv-probe">
          {canBluetooth() && <button type="button" className="sv-key sv-key--quiet sv-probe__connect"
            onClick={() => (probe.status === 'lost' ? reconnectBluetooth()
              : connectBluetooth({ pullF, onTemp: (f) => addReading(f) }))}>
            {probe.status === 'lost' ? 'Reconnect the thermometer' : 'Connect a Bluetooth thermometer'}</button>}
          {probe.message && <p className="cc-help" role="alert">{probe.message}</p>}
          <Stepper label="The center reads, °F" steps={[{ d: 5 }, { d: 1 }]} shown={`${tapF}°F`}
            onStep={(d) => setTapF(stepValue(tapF, d, { min: 30, max: 160, fine: 1 }))} />
          <button type="button" className="sv-key" onClick={() => addReading(tapF)}>Log this reading</button>
        </div>
      )}
      <div className="ch-end">
        <button type="button" className="sv-key sv-key--go" onClick={() => onEnd(true)}>
          Pulled it: save {cook.readings.length} readings</button>
        <button type="button" className="sv-key sv-key--quiet" onClick={() => onEnd(false)}>End without saving</button>
      </div>
      <p className="cc-help">Saved cooks with three or more readings tune the planner to this oven
        {cook.form.fan ? ' with the fan on' : ''}. Leave the thermometer in from the start for the best fit.</p>
    </section>
  );
}

function OvenTuning({ tuning, onForget, signedOut }) {
  if (!tuning) return signedOut ? <p className="cc-help">Sign in to keep your cooks, and this oven’s tuning, on every device.</p> : null;
  const pct = Math.round((tuning.h / tuning.base - 1) * 100);
  return (
    <p className="cc-help ch-tuned">
      Tuned to this oven from {tuning.cooks} cook{tuning.cooks === 1 ? '' : 's'}: it heats
      {' '}{pct === 0 ? 'as the planner expected' : `${Math.abs(pct)}% ${pct > 0 ? 'faster' : 'slower'} than the planner’s default`}
      {' '}(fits to {tuning.rms_c.toFixed(1)}°C).{signedOut ? ' Sign in to keep it on every device.' : ''}
      {' '}<button type="button" className="sv-link" onClick={onForget}>Forget</button>
    </p>
  );
}

function readAlpha() {
  const value = load(CALIBRATION_KEY)?.alpha;
  return Number.isFinite(value) && value >= 0.6 && value <= 2.5 ? value : undefined;
}

function subscribeCalibration(listener) {
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}

export default function RoastApp() {
  const [form, setFormState] = useState(() => ({ ...DEFAULT, ...load(FORM_KEY, {}) }));
  const alpha = useSyncExternalStore(subscribeCalibration, readAlpha, readAlpha);
  const [ovens, setOvens] = useState(() => load(OVEN_KEY, {}));
  const [tuneError, setTuneError] = useState(null);
  const [syncError, setSyncError] = useState(null);
  const identity = useCommonsIdentity();
  const userId = identity.user?.id;
  const cook = useSyncExternalStore(subscribeCook, readCook, noCook);
  const tuning = ovens[ovenKey(form.fan)] ?? null;
  const shown = useDeferredValue(form);
  const shownTuning = ovens[ovenKey(shown.fan)];
  const query = queryOf(shown, shownTuning?.h, fittedAlpha(shownTuning, alpha));
  const planAlpha = fittedAlpha(tuning, alpha);
  const currentQuery = queryOf(form, tuning?.h, planAlpha);
  planFor(currentQuery);

  const setForm = (next) => { setFormState(next); save(FORM_KEY, next); };
  const set = (key) => (value) => setForm({ ...form, [key]: value });
  const pickMethod = (method) => setForm({ ...form, method, ovenF: OVENS_F[method][method === 'roast' ? 0 : 2],
    ...(method === 'reverse_sear' ? { shape: 'slab', ...SHAPE_DEFAULT.slab } : {}) });
  const pickShape = (shape) => setForm({ ...form, shape, ...SHAPE_DEFAULT[shape] });
  const saveOvens = (next) => { setOvens(next); save(OVEN_KEY, next); };

  // The plan is on screen by the time Start can be tapped; a failed one is shown there already.
  const start = () => planFor(currentQuery).then(
    (plan) => writeCook({ form, startedAt: Date.now(), pullF: Math.round(toF(plan.pull_c)), readings: [],
      forecast: form.ovenF >= HOT_OVEN_F ? null : {
        thickness_mm: form.mm, shape: form.shape, alpha: planAlpha, model_version: plan.model_version, reached: plan.reached,
        minutes: plan.minutes, peak_c: plan.peak_c, carryover_c: plan.carryover_c,
        curve: plan.trace.filter(p => p.phase === 'oven').map(p => [p.min, p.core]),
      },
    }),
    () => {},
  );
  const pending = useRef(new Map());
  const retune = async (fan, cooks) => {
    const mine = cooks.filter((c) => c.form.fan === fan && c.readings.length >= 3);
    if (!mine.length) return;
    const request = Symbol();
    pending.current.set(fan, request);
    let body;
    try {
      body = await calculateTuning({ fan, ...(alpha != null && { alpha }), cooks: mine.map((c) => ({
        shape: c.form.shape, thickness_mm: Math.round(c.form.mm), start_c: c.form.start,
        weight_g: Math.round(c.form.lb * G_PER_LB), oven_c: Math.round(toC(c.form.ovenF)), readings: c.readings,
      })) });
    } catch (error) {
      if (pending.current.get(fan) === request) setTuneError(error.message);
      return;
    }
    if (pending.current.get(fan) !== request) return;
    setTuneError(null);
    forgetPlans();
    const entry = { h: body.h, alpha: alpha ?? DEFAULT_ALPHA, base: body.default_h, rms_c: body.rms_c, cooks: body.cooks };
    saveOvens({ ...load(OVEN_KEY, {}), [ovenKey(fan)]: entry });
  };
  const refreshOvens = useEffectEvent(async (changed, signal) => {
    for (const fan of [false, true]) {
      if (signal.aborted) return;
      const entry = ovens[ovenKey(fan)];
      if (changed.includes(fan) || (entry && fittedAlpha(entry, alpha) !== (alpha ?? DEFAULT_ALPHA))) {
        await retune(fan, load(COOKS_KEY, []));
      }
    }
  });
  useEffect(() => {
    const controller = new AbortController();
    const requests = pending.current;
    const sync = userId ? syncCooks() : Promise.resolve([]);
    sync.then((changed) => {
      if (controller.signal.aborted) return;
      setSyncError(null);
      refreshOvens(changed, controller.signal);
    }, (error) => {
      if (controller.signal.aborted) return;
      setSyncError(error.message);
      refreshOvens([], controller.signal);
    }).then(() => (userId && !controller.signal.aborted ? importCooks() : [])).then((changed) => {
      if (changed.length) refreshOvens(changed, controller.signal);
    });
    return () => { controller.abort(); requests.clear(); };
  }, [userId, alpha]);
  const endCook = (keep) => {
    disconnect();
    const ended = cookState;
    writeCook(null);
    if (!keep || !ended || ended.readings.length < 3) return;
    const saved = keepCook({ form: ended.form, startedAt: ended.startedAt, readings: ended.readings });
    retune(ended.form.fan, load(COOKS_KEY, []));
    if (userId) {
      uploadCook(saved).then(() => setSyncError(null),
        (error) => setSyncError(`Saved on this device only: ${error.message}`));
    }
  };
  // Forgetting an oven forgets its cooks too, here and in the account, so no device refits it.
  const forgetOven = () => {
    const fan = form.fan;
    pending.current.delete(fan);
    forgetPlans();
    save(COOKS_KEY, load(COOKS_KEY, []).filter((c) => c.form.fan !== fan));
    const next = { ...ovens }; delete next[ovenKey(fan)]; saveOvens(next);
    if (userId) forgetCooks(fan).catch((error) => setSyncError(error.message));
  };

  const roastShape = form.shape === 'cylinder';
  const loading = <p className="cc-caption sv-loading" aria-busy="true">Calculating…</p>;
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main">
        <header className="sv-screen__head"><h1 className="cc-h1 sv-title">Oven roast</h1></header>
        {cook ? (
          <Cooking cook={cook} pullF={cook.pullF} onEnd={endCook} />
        ) : (
          <>
            <section className="sv-form ch-form" aria-label="The meat and the oven">
              <div className="sv-form__col">
                <Segmented label="Method" className="sv-tiles" value={form.method} onChange={pickMethod}
                  items={METHODS.map((m) => ({ key: m.key, label: m.name, name: tile(m.name, m.what) }))} />
                {form.method === 'roast' && <Segmented label="Cut" items={SHAPES} value={form.shape} onChange={pickShape} />}
                <Stepper label={roastShape ? 'Across the roast' : 'Thickness'}
                  steps={[{ d: MM_PER_IN / 2, text: '½″' }, { d: MM_PER_IN / 8, text: '⅛″' }]}
                  shown={fmtDepth(form.mm)} note={`${Math.round(form.mm)} mm`}
                  onStep={(d) => set('mm')(stepValue(form.mm, d, { min: 12, max: roastShape ? 200 : 100, fine: MM_PER_IN / 8 }))} />
                <Stepper label="Weight, lb" steps={[{ d: 1 }, { d: 0.1, text: '.1' }]} shown={`${form.lb} lb`}
                  onStep={(d) => set('lb')(stepValue(form.lb, d, { min: 0.3, max: 22, fine: 0.1 }))} />
                <Segmented label="Starts" className="sv-tiles" value={form.start} onChange={set('start')}
                  items={STARTS.map((s) => ({ key: s.c, label: s.name, name: tile(s.name, fmtF(s.c)) }))} />
              </div>
              <div className="sv-form__col">
                <Doneness value={form.target} onChange={set('target')} />
                <Segmented label="Oven" className="sv-tiles" value={form.ovenF} onChange={set('ovenF')}
                  items={OVENS_F[form.method].map((f) => ({ key: f, label: `${f}°F`, name: <b>{f}°F</b> }))} />
                <Segmented label="Fan (convection)" items={[{ key: false, name: 'Off' }, { key: true, name: 'On' }]}
                  value={form.fan} onChange={set('fan')} />
                <OvenTuning tuning={tuning} onForget={forgetOven} signedOut={identity.status === 'signed-out'} />
                {tuneError && <p className="cc-notice cc-notice--error" role="alert">{tuneError}</p>}
                {syncError && <p className="cc-notice cc-notice--error" role="alert">{syncError}</p>}
              </div>
            </section>
            <PlanError query={query}>
              <Suspense fallback={loading}>
                <Answer query={query} form={shown} stale={shown !== form} />
              </Suspense>
            </PlanError>
            <nav className="sv-nav" aria-label="Cook">
              <button type="button" className="sv-key sv-key--go sv-nav__next" onClick={start}>Start cook</button>
            </nav>
          </>
        )}
      </main>
    </div>
  );
}
