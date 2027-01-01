import { Link } from 'react-router-dom';
import SiteHeader from '../components/SiteHeader.jsx';
import { PixelCanvas } from './PixelStage.jsx';
import { drawCrew } from './pixelFood.js';
import { Sprite } from '../sousvide/Sprites.jsx';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';
import './poke.css';

// Cozy Chefs: one kitchen app that works out the heat. Each technique is its own page under /chefs.
export const TECHNIQUES = [
  { to: '/chefs/fish', sprite: 'fish', name: 'Whole roast fish', what: 'Starring Fishini Bakerini.' },
  { to: '/chefs/frozen', sprite: 'steak', name: 'From frozen', what: 'Starring Steakolo Freezolo.' },
  { to: '/chefs/roast', sprite: 'flame', name: 'Oven roast', what: 'Low and slow, then a hard sear.' },
  { to: '/chefs/sousvide', sprite: 'ribeye-bone', name: 'Sous vide', what: 'Bath times for any steak.' },
];

export default function ChefsHome() {
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main pk pk-home">
        <h1 className="pk-say">Who’s getting cooked?</h1>
        <div className="pk-stage"><PixelCanvas draw={drawCrew} label="A round pixel fish and steak in sneakers with their small friends, and a sleeping cat" /></div>
        <ul className="ch-techniques">
          {TECHNIQUES.map((t) => (
            <li key={t.to}><Link className="sv-key pk-pick" to={t.to}>
              <Sprite name={t.sprite} scale={4} /><b>{t.name}</b><small>{t.what}</small></Link></li>
          ))}
        </ul>
        <Link className="ch-reference" to="/chefs/science">Science &amp; Sources</Link>
      </main>
    </div>
  );
}
