import { useMemo, useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import CookClock from './CookClock.jsx';
import { Evidence, FishGuidance } from './Evidence.jsx';
import { fishPlan } from './fish.js';
import { load, save } from './cooks.js';
import { Segmented, Stepper, fmtDepth, stepValue, toC } from '../sousvide/SousVideApp.jsx';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';

// A whole or butterflied fish at 425°F, after @brickitybrick.cooks' video. The times and
// temperatures are ours (fish.js); the video roasts "until done".
const VIDEO = 'https://www.tiktok.com/@brickitybrick.cooks/video/7720382056894663950';
const FORM_KEY = 'chefs.fish';
const MM_PER_IN = 25.4;
const EIGHTH = MM_PER_IN / 8;
const CUTS = [{ key: 'whole', name: 'Whole', what: 'On the bone', mm: 1.5 * MM_PER_IN },
  { key: 'butterflied', name: 'Butterflied', what: 'Opened flat', mm: 0.75 * MM_PER_IN }];
const DONENESS = [{ f: 135, name: 'Softer' }, { f: 145, name: 'Fully cooked' }];
const DEFAULT = { cut: 'whole', mm: CUTS[0].mm, doneF: 145 };
const SHORT_F = 5;
const tile = (name, sub) => <><b>{name}</b><small>{sub}</small></>;

const PREP = {
  whole: 'Pat the cleaned fish dry. Cut a shallow crosshatch into both sides.',
  butterflied: 'Snip off the sharp fins. Open the fish flat and pat it dry.',
};
const PROBE = {
  whole: 'the thickest part, behind the head. Go in until you touch the backbone, then back off a little',
  butterflied: 'the thickest part of the flesh. Go in from the side so the tip sits in the middle',
};

function Toppings() {
  return (
    <section className="ch-extra" aria-labelledby="toppings">
      <h2 className="cc-h3" id="toppings">Toppings (optional)</h2>
      <p><b>Ssamjang butter.</b> Mix soft butter, ssamjang and chopped green onion. Rub it over both sides and into the cuts
        before roasting. Serve with baby mustard greens, lime and more green onion.</p>
      <p><b>Green tomato salsa.</b> Broil shallots, garlic, padrón peppers and green tomatoes until soft and caramelized.
        Blend with olive oil, lime zest and lime juice. Stir in chopped mustard greens and spoon it over the cooked fish.</p>
      <p className="cc-help">Both are from <a href={VIDEO} target="_blank" rel="noreferrer">@brickitybrick.cooks’
        video</a>, which roasts at 425°F “until done”. It gives no amounts, roasting times or
        temperature for the fish. Those times and temperatures are ours.</p>
    </section>
  );
}

export default function FishApp() {
  const [form, setFormState] = useState(() => ({ ...DEFAULT, ...load(FORM_KEY, {}) }));
  const setForm = (next) => { setFormState(next); save(FORM_KEY, next); };
  const { cut, mm, doneF } = form;
  const pullF = doneF - SHORT_F;
  const { minutes, minutesRange: [fast, slow] } = useMemo(() => fishPlan({ mm, cut, pullC: toC(pullF) }), [mm, cut, pullF]);
  const checkAt = Math.max(2, Math.floor(fast) - 1);
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main">
        <header className="sv-screen__head"><h1 className="cc-h1 sv-title">Whole roast fish</h1></header>
        <section className="sv-form ch-form" aria-label="The fish">
          <div className="sv-form__col">
            <Segmented label="Fish" className="sv-tiles" value={cut}
              onChange={(key) => setForm({ ...form, cut: key, mm: CUTS.find((c) => c.key === key).mm })}
              items={CUTS.map((c) => ({ key: c.key, label: c.name, name: tile(c.name, c.what) }))} />
            <Stepper label="Thickest part" steps={[{ d: MM_PER_IN / 2, text: '½″' }, { d: EIGHTH, text: '⅛″' }]}
              shown={fmtDepth(mm)} note={`${Math.round(mm)} mm`}
              onStep={(d) => setForm({ ...form, mm: stepValue(mm, d, { min: MM_PER_IN / 2, max: 2 * MM_PER_IN, fine: EIGHTH }) })} />
          </div>
          <div className="sv-form__col">
            <Segmented label="Doneness, after the rest" className="sv-tiles" value={doneF}
              onChange={(key) => setForm({ ...form, doneF: key })}
              items={DONENESS.map((d) => ({ key: d.f, label: `${d.name}, ${d.f}°F`, name: tile(d.name, `${d.f}°F`) }))} />
          </div>
        </section>
        <section className="sv-answer ch-answer" aria-label="Plan">
          <p className="ch-pull"><span className="cc-label">Pull it out at</span><b>{pullF}°F</b>
            <small>after about {Math.round(minutes)} min at 425°F, anywhere
              from {Math.floor(fast)} to {Math.ceil(slow)} min</small></p>
          <ol className="ch-steps">
            <li>Heat the oven to 425°F. {PREP[cut]}</li>
            <li>Season it and set it on a lined sheet pan{cut === 'butterflied' && ', skin side down'}.</li>
            <li>Roast. From minute <b>{checkAt}</b>, check {PROBE[cut]}.</li>
            <li>Pull it at <b>{pullF}°F</b> and rest it 5 minutes.</li>
            <li>Check again. If it hasn’t reached {doneF}°F, put it back in the oven.</li>
          </ol>
          <CookClock id="fish" start="The fish is in the oven" moments={[
            { at: checkAt, label: `Start checking the fish. Pull it at ${pullF}°F` },
            { at: Math.round(minutes), label: `The fish is probably at ${pullF}°F. Check it` },
          ]} />
          <Toppings />
          <Evidence guidance={<FishGuidance />}>
            <p>Heat has to travel from the surface to the middle, so thickness sets the time more than weight does.
              Ovens vary a lot in how fast they heat the surface, and flat and round fish cook differently.
              That’s why the range is wide.</p>
            <p>Bones and an open belly aren’t in the estimate. Go by the thermometer.</p>
          </Evidence>
        </section>
      </main>
    </div>
  );
}
