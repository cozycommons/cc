import { Link } from 'react-router-dom';
import SiteHeader from '../components/SiteHeader.jsx';
import '@cozy/design-system/commons/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';

// Cozy Chefs: one kitchen app that works out the heat. Each technique is its own page under /chefs.
export const TECHNIQUES = [
  { to: '/chefs/sousvide', icon: '🥩', name: 'Sous vide', what: 'Bath time for any steak, and what a hotter bath saves.' },
  { to: '/chefs/roast', icon: '🔥', name: 'Oven roast', what: 'Reverse sear or roast: when to pull, and how far the rest carries it.' },
  { to: '/chefs/frozen', icon: '🧊', name: 'From frozen', what: 'Freezer to hot pan: when to flip a steak, and when to pull it.' },
  { to: '/chefs/fish', icon: '🐟', name: 'Whole roast fish', what: 'How long at 425°F, where to check it, and what it should read.' },
];

export default function ChefsHome() {
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" />
      <main className="sv-main">
        <header className="sv-screen__head"><h1 className="cc-h1 sv-title">Cozy Chefs</h1></header>
        <p className="cc-help">Heat-conduction timers for steaks, roasts and fish.</p>
        <ul className="ch-techniques">
          {TECHNIQUES.map((t) => (
            <li key={t.to}><Link className="ch-technique" to={t.to}>
              <span aria-hidden="true">{t.icon}</span><b>{t.name}</b><small>{t.what}</small></Link></li>
          ))}
        </ul>
        <Link className="ch-reference" to="/chefs/science">Science &amp; Sources</Link>
      </main>
    </div>
  );
}
