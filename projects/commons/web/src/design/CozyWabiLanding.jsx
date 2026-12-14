import React from 'react';
import { Link } from 'react-router-dom';
import '@cozy/design-system/cozy-wabi/components.css';
import './cozy-home.css';
import { Bike, LayoutGrid } from 'lucide-react';
import SiteHeader from '../components/SiteHeader.jsx';

export default function CozyWabiLanding() {
  React.useEffect(() => {
    document.body.classList.add('commons-home-body');
    return () => document.body.classList.remove('commons-home-body');
  }, []);

  return (
    <div className="cc-page commons-home">
      <SiteHeader />

      <main>
        <section className="cc-home-shelf" id="shelf" aria-label="Projects">
          <div className="cc-home-shelf__projects">
            <span className="cc-home-shelf__backdrop" aria-hidden="true" />
            <span className="cc-home-shelf__line cc-home-shelf__line--top" aria-hidden="true" />
            <span className="cc-home-shelf__line cc-home-shelf__line--bottom" aria-hidden="true" />
            <Link className="cc-home-project" to="/dice" aria-label="Open Dice beer die records and stats">
              <span className="cc-home-project__icon" aria-hidden="true">
                <span className="cc-home-die"><i /></span>
              </span>
              <div className="cc-home-project__body">
                <h2>Dice</h2>
                <p>Beer die records and stats.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <Link className="cc-home-project" to="/arcade" aria-label="Open Arcade classic block games">
              <span className="cc-home-project__icon" aria-hidden="true"><img src="/arcade-icon.png" alt="" width="24" height="24" className="cc-home-arcade-icon" /></span>
              <div className="cc-home-project__body">
                <h2>Arcade</h2>
                <p>Classic block games in your browser.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <Link className="cc-home-project" to="/coach" aria-label="Open Cozy Coach 3D replay study and flash lab">
              <span className="cc-home-project__icon" aria-hidden="true">
                <img src="/coach-icon.png" alt="" width="28" height="28" className="cc-home-arcade-icon" />
              </span>
              <div className="cc-home-project__body">
                <h2>Cozy Coach</h2>
                <p>3D replay study, flash physics, and personal playbooks.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <Link className="cc-home-project cc-home-project--crowdset" to="/crowdset" aria-label="Open Crowdset concert videos">
              <span className="cc-home-project__icon" aria-hidden="true">♫</span>
              <div className="cc-home-project__body">
                <h2>Crowdset</h2>
                <p>Shared concert videos.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <Link className="cc-home-project" to="/fantasy" aria-label="Open fantasy basketball predictions">
              <span className="cc-home-project__icon" aria-hidden="true">◎</span>
              <div className="cc-home-project__body">
                <h2>Fantasy</h2>
                <p>League predictions, updated daily.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <Link className="cc-home-project" to="/trips" aria-label="Open Cozy Trips shared trip expenses">
              <span className="cc-home-project__icon" aria-hidden="true">↗</span>
              <div className="cc-home-project__body">
                <h2>Cozy Trips</h2>
                <p>Good trips. Clear tabs.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <Link className="cc-home-project" to="/bikes" aria-label="Open Cozy Bikes live Citi Bike stations">
              <span className="cc-home-project__icon" aria-hidden="true"><Bike size={26} strokeWidth={1.8} /></span>
              <div className="cc-home-project__body">
                <h2>Bikes</h2>
                <p>A Citi Bike or a dock, and the odds when you arrive.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <a className="cc-home-project" href="https://vital.cozycommons.dev" aria-label="Open VITAL Brooklyn live headcount">
              <span className="cc-home-project__icon" aria-hidden="true">🧗</span>
              <div className="cc-home-project__body">
                <h2>VITAL</h2>
                <p>How busy the Brooklyn gym is now, and when it's quiet.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </a>
            <Link className="cc-home-project" to="/chefs" aria-label="Open Cozy Chefs kitchen planners">
              <span className="cc-home-project__icon" aria-hidden="true">🍳</span>
              <div className="cc-home-project__body">
                <h2>Cozy Chefs</h2>
                <p>Sous vide, oven roasts and reverse sears: how long, when to pull, and the carryover.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <Link className="cc-home-project" to="/floor-planner" aria-label="Open Cozy Floor Planner">
              <span className="cc-home-project__icon" aria-hidden="true">⌑</span>
              <div className="cc-home-project__body">
                <h2>Floor Planner</h2>
                <p>Measured room plans, shared by email.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </Link>
            <a className="cc-home-project" href="https://apps.cozycommons.dev" aria-label="Open Cozy Apps directory">
              <span className="cc-home-project__icon" aria-hidden="true"><LayoutGrid size={26} strokeWidth={1.8} /></span>
              <div className="cc-home-project__body">
                <h2>Apps</h2>
                <p>Directory for your Cozy Apps.</p>
              </div>
              <span className="cc-home-project__arrow" aria-hidden="true">↗</span>
            </a>
          </div>
        </section>
      </main>
    </div>
  );
}
