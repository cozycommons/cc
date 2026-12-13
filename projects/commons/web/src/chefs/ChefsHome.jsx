import { Link } from 'react-router-dom';
import SiteHeader from '../components/SiteHeader.jsx';
import '@cozy/design-system/cozy-wabi/components.css';
import '../sousvide/sousvide.css';
import './chefs.css';

// Cozy Chefs: one kitchen app that works out the heat. Each technique is its own page under /chefs.
export const TECHNIQUES = [
  { to: '/chefs/sousvide', icon: '🥩', name: 'Sous vide', what: 'Bath time for any steak, and what a hotter bath saves.' },
  { to: '/chefs/roast', icon: '🔥', name: 'Oven roast', what: 'Reverse sear or roast: when to pull, and how far the rest carries it.' },
];

export default function ChefsHome() {
  return (
    <div className="sv-page ch-page">
      <SiteHeader product="Cozy Chefs" to="/chefs" icon="🍳" onSignIn={null} />
      <main className="sv-main">
        <header className="sv-screen__head"><h1 className="cc-h1 sv-title">Cozy Chefs</h1></header>
        <p className="cc-help">Planners that solve the heat through your meat, from what you measure.</p>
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
