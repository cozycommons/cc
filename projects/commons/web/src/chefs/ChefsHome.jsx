import { Link } from 'react-router-dom';
import SiteHeader from '../components/SiteHeader.jsx';
import { FishBlob, SteakBlob } from './Blobs.jsx';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';
import './poke.css';

const FishFace = () => <FishBlob mm={38} layers={[20, 30, 45, 60, 80]} mood="idle" />;
const SteakFace = () => <SteakBlob mm={30} layers={[-18, -10, 20, 50, 70]} mood="idle" />;

// Cozy Chefs: one kitchen app that works out the heat. Each technique is its own page under /chefs.
export const TECHNIQUES = [
  { to: '/chefs/fish', Face: FishFace, name: 'Whole roast fish', what: 'Squish it, cook it, poke it.' },
  { to: '/chefs/frozen', Face: SteakFace, name: 'From frozen', what: 'Freezer steak, straight in the pan.' },
  { to: '/chefs/roast', icon: '🔥', name: 'Oven roast', what: 'Low and slow, then a hard sear.' },
  { to: '/chefs/sousvide', icon: '🥩', name: 'Sous vide', what: 'Bath times for any steak.' },
];

export default function ChefsHome() {
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main">
        <header className="sv-screen__head"><h1 className="cc-h1 sv-title">Cozy Chefs</h1></header>
        <p className="cc-help">Who’s getting cooked?</p>
        <ul className="ch-techniques pk-home">
          {TECHNIQUES.map((t) => (
            <li key={t.to}><Link className="ch-technique" to={t.to}>
              <span aria-hidden="true">{t.Face ? <t.Face /> : t.icon}</span><b>{t.name}</b><small>{t.what}</small></Link></li>
          ))}
        </ul>
        <Link className="ch-reference" to="/chefs/science">Science &amp; Sources</Link>
      </main>
    </div>
  );
}
