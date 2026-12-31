import { useDeferredValue, useMemo, useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import CookClock from './CookClock.jsx';
import Doneness from './Doneness.jsx';
import { Evidence } from './Evidence.jsx';
import { SOURCES } from './frozenEvidence.js';
import { frozenPlan } from './frozen.js';
import { load, save } from './cooks.js';
import { Stepper, fmtDepth, fmtF, stepValue, toF } from '../sousvide/SousVideApp.jsx';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';

// A steak from the freezer to a very hot pan, after @ash.atethat's video. The times and
// temperatures are ours (frozen.js); the video gives none.
const VIDEO = 'https://www.tiktok.com/@ash.atethat/video/7724859792476392718';
const FORM_KEY = 'chefs.frozen';
const MM_PER_IN = 25.4;
const EIGHTH = MM_PER_IN / 8;
const DEFAULT = { mm: MM_PER_IN, target: 54.5 };
// From here the pan alone can take over half an hour on high heat, so the oven finishes it.
const OVEN_FROM_MM = 1.5 * MM_PER_IN;
const OVEN_SHORT_C = 5 / 1.8;
const OVEN_CHECK_MIN = 15;
const BUTTER = ['1 tbsp gochujang', '1 tbsp unsalted butter', '1 tsp sesame oil', '1 tsp sugar'];

const minutesRange = ([lo, hi]) => `${Math.floor(lo)} to ${Math.ceil(hi)} min`;
const degreesRange = ([lo, hi]) => `${Math.round(toF(lo))} to ${fmtF(hi)}`;

function PanPlan({ plan }) {
  const pull = fmtF(plan.pullC);
  const checkAt = Math.max(4, Math.floor(plan.minutesRange[0]) - 1);
  const likelyAt = Math.round(plan.minutes);
  return (
    <>
      <p className="ch-pull"><span className="cc-label">Pull it out at</span><b>{pull}</b>
        <small>after about {Math.round(plan.minutes)} min, anywhere from {minutesRange(plan.minutesRange)}</small></p>
      <ol className="ch-steps">
        <li>Pat the frozen boneless steak dry. Get a cast iron pan very hot with enough oil to cover the bottom. It will splatter.</li>
        <li><b>2 minutes</b> on the first side, then <b>2 minutes</b> on the second. Keep the heat high.</li>
        <li>Then <b>flip every minute</b>.</li>
        <li>From minute {checkAt}, check the center at every flip.
          Pull at {pull}.</li>
        <li>Rest 5 minutes on a wire rack. The center climbs to about {fmtF(plan.peakC)}
          {' '}({degreesRange(plan.peakRangeC)}). If it stops short, put it back in the pan.</li>
      </ol>
      <CookClock id="frozen" start="The steak is in the pan" moments={[
        { at: checkAt, label: `Start checking the steak. Pull it at ${pull}` },
        ...(likelyAt > checkAt ? [{ at: likelyAt, label: `The steak is probably at ${pull}. Check it` }] : []),
      ]} />
    </>
  );
}

function OvenPlan({ plan, targetC }) {
  const pull = fmtF(targetC - OVEN_SHORT_C);
  return (
    <>
      <p className="ch-pull"><span className="cc-label">Pull it out at</span><b>{pull}</b>
        <small>after browning in the pan and finishing in a 275°F oven</small></p>
      <p className="cc-notice">This steak is too thick for the pan alone. It could
        take {minutesRange(plan.minutesRange)} on high heat.</p>
      <ol className="ch-steps">
        <li>Heat the oven to 275°F. Pat the frozen boneless steak dry. Get a cast iron pan very hot with enough oil to cover
          the bottom. It will splatter.</li>
        <li>Brown it <b>90 seconds a side</b>.</li>
        <li>Move it to a rack in the oven. Check the center from {OVEN_CHECK_MIN} minutes. <a href={SOURCES.oven} target="_blank"
          rel="noreferrer">Cook’s Illustrated</a> took 18 to 22 minutes but doesn’t give a thickness, so yours may take longer.</li>
        <li>Pull at {pull}, then rest 5 minutes on a wire rack.</li>
      </ol>
      <CookClock id="frozen" start="The steak is in the oven" moments={[
        { at: OVEN_CHECK_MIN, label: `Start checking the steak. Pull it at ${pull}` },
      ]} />
    </>
  );
}

function Butter() {
  return (
    <section className="ch-extra" aria-labelledby="butter">
      <h2 className="cc-h3" id="butter">Gochujang butter (optional)</h2>
      <ul>{BUTTER.map((item) => <li key={item}>{item}</li>)}</ul>
      <p>Mix, then spread it on top near the end. After the steak moves to the rack, pour the pan juices over it.
        Slice and serve over rice.</p>
      <p className="cc-help">Butter and flipping method from <a href={VIDEO} target="_blank" rel="noreferrer">@ash.atethat’s
        video</a>. The video gives no thickness, total time or temperature. Those are our estimates.</p>
    </section>
  );
}

export default function FrozenApp() {
  const [form, setFormState] = useState(() => ({ ...DEFAULT, ...load(FORM_KEY, {}) }));
  const set = (key) => (value) => {
    const next = { ...form, [key]: value };
    setFormState(next);
    save(FORM_KEY, next);
  };
  const { mm, target } = useDeferredValue(form);
  const plan = useMemo(() => frozenPlan({ mm, targetC: target }), [mm, target]);
  const thick = mm > OVEN_FROM_MM - 1;
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main">
        <header className="sv-screen__head"><h1 className="cc-h1 sv-title">Steak from frozen</h1></header>
        <section className="sv-form ch-form" aria-label="The steak">
          <div className="sv-form__col">
            <Stepper label="Thickness" steps={[{ d: MM_PER_IN / 2, text: '½″' }, { d: EIGHTH, text: '⅛″' }]}
              shown={fmtDepth(form.mm)} note={`${Math.round(form.mm)} mm`}
              onStep={(d) => set('mm')(stepValue(form.mm, d, { min: 5 * EIGHTH, max: 2 * MM_PER_IN, fine: EIGHTH }))} />
          </div>
          <div className="sv-form__col"><Doneness value={form.target} onChange={set('target')} /></div>
        </section>
        <section className="sv-answer ch-answer" aria-label="Plan">
          {thick ? <OvenPlan plan={plan} targetC={target} /> : <PanPlan plan={plan} />}
          <Butter />
          <Evidence lowOven={thick}>
            <p>The frozen middle has to thaw before it can warm, which takes more heat than warming it afterwards.
              Meanwhile the outside gets hot, and on high heat to the end that heat keeps moving inward.
              {!thick && ' That’s why the center climbs 20°F or more after you pull it.'}</p>
            <p>Pans and steaks vary, so the time is a wide range. Go by the thermometer.</p>
          </Evidence>
          <p className="cc-help"><a href={SOURCES.freezing} target="_blank" rel="noreferrer">USDA says</a> meat can be
            cooked from frozen, and takes about one and a half times as long.</p>
        </section>
      </main>
    </div>
  );
}
