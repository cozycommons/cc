import SiteHeader from '../components/SiteHeader.jsx';
import { BeefGuidance, FishGuidance, ovenGuidance } from './Evidence.jsx';
import { BAKED, FISH_SOURCES, WHOLE } from './fishEvidence.js';
import { GRILLED, PATTIES, RESTED, SOURCES } from './frozenEvidence.js';

const backend = 'https://github.com/cozycommons/cc/blob/3d0e22e87b3b3701b9ccd7f92de306423ea3dc1b/projects/commons/backend';
const pages = 'https://github.com/cozycommons/cc/blob/main/projects/commons/web/src/chefs';
const experiments = backend + '/sousvide/experiments';

const signed = (value, digits) => `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(digits)}`;
const percent = ({ measured, model }) => `${signed((model / measured - 1) * 100, 0)}%`;

export default function Science() {
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main ch-science">
        <h1 className="cc-h1">Science &amp; Sources</h1>
        <section>
          <span className="cc-label">Official guidance</span>
          <h2 className="cc-h3">Doneness and food safety</h2>
          <BeefGuidance />
          <FishGuidance />
          <p>A center reading of 130°F describes doneness. It can’t tell you how long the coldest part
            stayed at that temperature. None of the planners checks a pasteurization schedule.</p>
          <p><a href={SOURCES.freezing}>USDA says</a> meat can be cooked from frozen, and takes about one and a half
            times as long.</p>
          <p>For conventional ovens, <a href={ovenGuidance}>USDA recommends at least 325°F</a>.
            The reverse sear presets run below that. The sous vide planner’s four-hour warning below 130°F
            is an app limit. A shorter time alone doesn’t establish safety.</p>
        </section>
        <section>
          <span className="cc-label">Model estimate</span>
          <h2 className="cc-h3">Why the center keeps warming</h2>
          <p>Heat moves from the hotter outer layers toward the cooler center, even after you pull the steak.
            The planners use the heat equation <span aria-label="rate of temperature change equals thermal diffusivity times the Laplacian of temperature">∂T/∂t = α∇²T</span>.
            The temperature difference between neighboring layers drives heat flow. The meat’s thermal
            diffusivity (α) sets how quickly the temperature evens out.</p>
          <p>We start with a uniform temperature and a simple shape. A thicker steak gives heat farther to travel.
            When you give only weight and thickness, we estimate the footprint from an assumed density.</p>
          <p><a href="https://douglasbaldwin.com/sous-vide.html">Douglas Baldwin’s guide, Appendix A</a>
            {' · '}<a href={backend + '/sousvide/model.py'}>Heat model and constants</a></p>
        </section>
        <section>
          <span className="cc-label">Measured cooks</span>
          <h2 className="cc-h3">How close were the bath times?</h2>
          <p>Our default model took <strong>14–47% longer</strong> to reach the comparison temperature in
            five published bath logs. All five missed our 10% timing goal. Cuts, starting conditions and
            probe placement varied, so don’t subtract a fixed percentage from your cook.</p>
          <p>See the <a href={experiments + '/results/validation.md#the-bath-coefficient-tested-directly'}>comparison table</a>,
            row α = 1.20 × 10⁻⁷ m²/s and h = 400 W/(m²·K). The report’s opening summary used an older
            bath coefficient of 95. The <a href={experiments + '/data/SOURCES.md'}>original studies and probe logs</a> include
            the limits of each measurement.</p>
        </section>
        <section>
          <span className="cc-label">Culinary recommendation</span>
          <h2 className="cc-h3">Reverse sear and carryover</h2>
          <p>The <a href="https://www.omahasteaks.com/blog/how-to-reverse-sear-a-steak/">low oven and hot pan technique</a> comes
            from cooking practice. Our <a href={backend + '/chefs/roast.py'}>oven model</a> estimates the pull temperature.
            It treats the surface as wet throughout the oven stage. In a hot oven the surface dries, and we
            predict far too much time. From 300°F we show only the temperature to pull at.</p>
          <p>We simulate both faces searing at once. Pan contact varies, and our <a href={experiments + '/data/SOURCES.md#sear-and-rest'}>sear measurements</a> don’t
            track the center through a full rest. The predicted peak and its timing remain uncertain.</p>
        </section>
        <section>
          <span className="cc-label">Model estimate</span>
          <h2 className="cc-h3">Why does the fish want to be poked?</h2>
          <p>Before the first reading we only know the thickness, and ovens, pans and fish vary a lot. So we simulate
            60 to 90 possible cooks. Your reading rules out the ones that don’t match.</p>
          <p>In simulated cooks, one reading cut the typical miss from about 2½ minutes to under 1 for a 1½″ fish. We
            haven’t tested that in a real kitchen yet.</p>
          <p><a href={pages + '/poke.js'}>How a reading changes the time</a></p>
        </section>
        <section>
          <span className="cc-label">Measured cooks</span>
          <h2 className="cc-h3">How close is the frozen steak plan?</h2>
          <p>We found <strong>no published temperature log of a frozen steak cooked only in a pan</strong>. These are the
            nearest measured cooks. The frozen rows weren’t used to set the model.</p>
          <div className="ch-scroll"><table className="ch-sweep">
            <thead><tr><th scope="col">Cook</th><th scope="col">Measured</th><th scope="col">Model</th><th scope="col">Error</th></tr></thead>
            <tbody>
              {[...GRILLED.map((r) => ({ ...r, unit: 'min', digits: 1 })), ...PATTIES.map((r) => ({ ...r, unit: 's', digits: 0 }))]
                .map((r) => <tr key={r.name}><th scope="row">{r.name}</th><td>{r.measured.toFixed(r.digits)} {r.unit}</td>
                  <td>{r.model.toFixed(r.digits)} {r.unit}</td><td>{percent(r)}</td></tr>)}
              {RESTED.map((r) => <tr key={r.inches}><th scope="row">{r.inches}″ thawed steak, climb while resting</th>
                <td>{r.measured}°F</td><td>{r.model.toFixed(1)}°F</td><td>{signed(r.model - r.measured, 1)}°F</td></tr>)}
            </tbody>
          </table></div>
          <p>The steaks are from <a href={SOURCES.kansas}>Kansas State</a>, grilled on both sides at once to 158°F. The paper
            leaves out the starting temperature and the gap between the plates, so we assumed both. The frozen patties
            are from <a href={SOURCES.patties}>Zorrilla and Singh</a>, timed to 140°F. We run slow on those.
            The resting climbs are one cook’s averages at <a href={SOURCES.rest}>SteakAdvisor</a>, and we set the
            pan’s heat to match them. Our center peaks up to 8 minutes later than theirs did, so the
            plan’s 5 minute rest comes from those tests.</p>
          <p>Each layer has to absorb the heat of thawing before it warms past 29°F. The time range covers slower and faster
            steaks and cooler and hotter pans. At 1½″ it runs to about 35 minutes on high heat, so from there we switch to browning and a 275°F oven, the method <a href={SOURCES.oven}>Cook’s Illustrated tested</a>. We don’t predict the oven time.</p>
          <p><a href={pages + '/frozen.js'}>Frozen steak model</a>{' and '}<a href={pages + '/frozenEvidence.js'}>measurements</a></p>
        </section>
        <section>
          <span className="cc-label">Measured cooks</span>
          <h2 className="cc-h3">How close are the fish times?</h2>
          <p>We found <strong>no published temperature log of a whole fish in an oven</strong>. These are the nearest
            measured cooks: small pieces, timed until the center reached 140°F.</p>
          <div className="ch-scroll"><table className="ch-sweep">
            <thead><tr><th scope="col">Cook</th><th scope="col">Measured</th><th scope="col">Model</th><th scope="col">Error</th></tr></thead>
            <tbody>
              {BAKED.map((r) => <tr key={r.name}><th scope="row">{r.name}</th><td>{r.measured.toFixed(1)} min</td>
                <td>{r.model.toFixed(1)} min</td><td>{percent(r)}</td></tr>)}
            </tbody>
          </table></div>
          <p>For the <a href={FISH_SOURCES.cod}>cod</a>, every number came from published measurements, with nothing adjusted. For
            the <a href={FISH_SOURCES.salmon}>salmon</a>, we set the oven’s heat to match, so that row isn’t a test. We add heat
            radiated from the oven walls for fish without foil.</p>
          <p>America’s Test Kitchen roasts <a href={FISH_SOURCES.whole}>whole fish of 1½ to 2 lb</a> at 500°F
            for {WHOLE.recipe.join(' to ')} minutes, until it reads 140°F. It gives no thickness. We
            get {WHOLE.model[0]} minutes at 1¼″ and {WHOLE.model[1]} at 1¾″.</p>
          <p>The time range covers weak and strong ovens, and flat and round fish. We don’t predict the climb while resting,
            because we found no measurement of it for fish. The plan pulls 5°F short and has you check again after 5 minutes.</p>
          <p><a href={pages + '/fish.js'}>Fish model</a>{' and '}<a href={pages + '/fishEvidence.js'}>measurements</a></p>
        </section>
        <section>
          <span className="cc-label">Personalized</span>
          <h2 className="cc-h3">What your probe changes</h2>
          <p>Sous vide readings adjust how quickly heat spreads through your steak and, when enough data
            is available, how quickly it enters from the bath. Oven readings adjust the heating rate separately
            for fan on and off. Neither fit measures how much heat your pan adds.</p>
        </section>
      </main>
    </div>
  );
}
