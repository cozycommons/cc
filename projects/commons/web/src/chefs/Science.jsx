import SiteHeader from '../components/SiteHeader.jsx';
import { BeefGuidance, ovenGuidance } from './Evidence.jsx';

const backend = 'https://github.com/cozycommons/cc/blob/3d0e22e87b3b3701b9ccd7f92de306423ea3dc1b/projects/commons/backend';
const experiments = backend + '/sousvide/experiments';

export default function Science() {
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" onSignIn={null} />
      <main className="sv-main ch-science">
        <h1 className="cc-h1">Science &amp; Sources</h1>
        <section>
          <span className="cc-label">Official guidance</span>
          <h2 className="cc-h3">Doneness and food safety</h2>
          <BeefGuidance />
          <p>A center reading of 130°F describes doneness. It can’t tell you how long the coldest part
            stayed at that temperature. Neither planner checks a pasteurization schedule.</p>
          <p>For conventional ovens, <a href={ovenGuidance}>USDA recommends at least 325°F</a>.
            The reverse sear presets run below that. The sous vide planner’s four-hour warning below 130°F
            is an app limit. A shorter time alone doesn’t establish safety.</p>
        </section>
        <section>
          <span className="cc-label">Model estimate</span>
          <h2 className="cc-h3">Why the center keeps warming</h2>
          <p>Heat moves from the hotter outer layers toward the cooler center, even after you pull the steak.
            Both planners use the heat equation <span aria-label="rate of temperature change equals thermal diffusivity times the Laplacian of temperature">∂T/∂t = α∇²T</span>.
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
            It treats the surface as wet throughout the oven stage. In a hot oven the surface dries, so we can
            predict too much time and too thin a gray band beneath the crust.</p>
          <p>We simulate both faces searing at once. Pan contact varies, and our <a href={experiments + '/data/SOURCES.md#sear-and-rest'}>sear measurements</a> don’t
            track the center through a full rest. The predicted peak and its timing remain uncertain.</p>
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
