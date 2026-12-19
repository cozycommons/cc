import React from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, CalendarDays, Dices, Trophy, UserRound } from 'lucide-react';

const TABS = [
  { id: 'play', label: 'Play', to: '/dice', icon: Dices, roots: ['/dice', '/dice/live', '/dice/history'] },
  { id: 'ranks', label: 'Rankings', to: '/dice/ranks', icon: Trophy, roots: ['/dice/ranks', '/dice/stats', '/dice/leaderboard', '/dice/elo-explained'] },
  { id: 'events', label: 'Events', to: '/dice/tournaments', icon: CalendarDays, roots: ['/dice/tournament', '/dice/tournaments'] },
  { id: 'you', label: 'You', to: '/dice/you', icon: UserRound, roots: ['/dice/you', '/dice/settings'] },
];

const isUnder = (pathname, root) => pathname === root || pathname.startsWith(`${root}/`);

function pageFor(pathname) {
  const path = pathname.replace(/\/$/, '');
  const tab = [...TABS].reverse().find(({ roots }) => roots.some((root) => isUnder(path, root))) || TABS[0];
  if (path === '/dice/log') return { tab, title: 'Log a result' };
  if (/^\/dice\/game\/[^/]+\/edit$/.test(path)) return { tab, title: 'Edit match' };
  if (isUnder(path, '/dice/game')) return { tab, title: 'Match' };
  if (isUnder(path, '/dice/tournament')) return { tab, title: 'Tournament' };
  if (isUnder(path, '/dice/profile')) return { tab: TABS[1], title: 'Player' };
  return { tab, title: tab.id === 'play' ? null : tab.label, isRoot: true };
}

function DiceMark() {
  return (
    <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="var(--ink)" />
      {[[7, 7], [17, 7], [12, 12], [7, 17], [17, 17]].map(([cx, cy]) => (
        <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2.1" fill={cx === 12 ? 'var(--pip)' : 'var(--roof)'} />
      ))}
    </svg>
  );
}

export default function DiceV2Shell({ auth }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { tab: activeTab, title, isRoot } = pageFor(pathname);
  const goBack = () => (window.history.length > 1 ? navigate(-1) : navigate('/dice'));

  return (
    <>
      <header className="dv-header">
        <div className="dv-header-inner">
          {!isRoot && (
            <button type="button" aria-label="Go back" className="dv-icon-btn dv-icon-btn-start" onClick={goBack}>
              <ArrowLeft size={24} />
            </button>
          )}
          <h1 className="dv-title dv-header-text">
            {title || <span className="dv-title-mark"><DiceMark />Dice</span>}
          </h1>
          {!auth.loading && !auth.user && (
            <button type="button" className="dv-btn dv-btn-primary dv-btn-sm" onClick={() => auth.signIn()}>Sign in</button>
          )}
        </div>
      </header>

      <main className="dv-main"><Outlet /></main>

      <nav className="dv-nav" aria-label="Dice navigation">
        <div className="dv-nav-inner">
          {TABS.map(({ id, label, to, icon: Icon }) => {
            const active = activeTab.id === id;
            return (
              <Link key={id} to={to} className="dv-nav-link" aria-current={active ? 'page' : undefined}>
                <Icon size={24} strokeWidth={active ? 2.4 : 1.8} />
                {label}
              </Link>
            );
          })}
        </div>
      </nav>
    </>
  );
}
