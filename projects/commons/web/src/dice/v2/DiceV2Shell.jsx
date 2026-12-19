import React from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Calendar, Play, Trophy, User } from 'lucide-react';

const NAV_TABS = [
  { id: 'play', label: 'Play', to: '/dice', icon: Play },
  { id: 'ranks', label: 'Ranks', to: '/dice/ranks', icon: Trophy },
  { id: 'events', label: 'Events', to: '/dice/tournaments', icon: Calendar },
  { id: 'you', label: 'You', to: '/dice/you', icon: User },
];

const ROOT_PATHS = new Set(['/dice', '/dice/', '/dice/ranks', '/dice/tournaments', '/dice/you']);

function activeTabFor(pathname) {
  if (pathname.startsWith('/dice/ranks') || pathname.startsWith('/dice/stats') || pathname.startsWith('/dice/leaderboard')) {
    return 'ranks';
  }
  if (pathname.startsWith('/dice/tournament')) {
    return 'events';
  }
  if (pathname.startsWith('/dice/you') || pathname.startsWith('/dice/settings') || pathname.startsWith('/dice/profile')) {
    return 'you';
  }
  return 'play';
}

export default function DiceV2Shell({ auth, onSwitchClassic, children }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const activeTab = activeTabFor(pathname);
  const isRootTab = ROOT_PATHS.has(pathname);
  const isSandbox = import.meta.env.VITE_DICE_LOCAL_HARNESS === 'true';

  const handleBack = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate('/dice');
    }
  };

  return (
    <div className="dice-v2">
      <header className="dice-v2-topbar">
        <div
          className="mx-auto flex items-center justify-between gap-2 px-4"
          style={{ maxWidth: 560, height: 56 }}
        >
          <div className="flex items-center gap-2 min-w-0">
            {!isRootTab && (
              <button
                type="button"
                aria-label="Go back"
                className="dice-v2-btn dice-v2-btn-ghost -ml-2"
                style={{ width: 44, padding: 0 }}
                onClick={handleBack}
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
            )}
            <Link to="/dice" className="flex items-center gap-2 min-w-0">
              <span aria-hidden="true" className="text-xl leading-none">🎲</span>
              <span className="dice-v2-display text-2xl tracking-tight">Dice</span>
            </Link>
            {isSandbox && (
              <span
                className="dice-v2-label px-2 py-0.5 rounded-full shrink-0"
                style={{ background: 'var(--dice-gold-soft)', color: '#7D5810' }}
              >
                Sandbox
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onSwitchClassic}
              className="dice-v2-btn dice-v2-btn-secondary"
              style={{ minHeight: 34, padding: '0 10px', fontSize: 12 }}
              title="Switch back to Classic Dice UI"
            >
              Classic UI
            </button>
            {!auth.loading && !auth.user && (
              <button
                type="button"
                onClick={() => auth.signIn()}
                className="dice-v2-btn dice-v2-btn-primary"
                style={{ minHeight: 36, padding: '0 12px', fontSize: 13 }}
              >
                Sign in
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="dice-v2-main">{children}</main>

      <nav className="dice-v2-bottom-nav" aria-label="Dice navigation">
        <div
          className="mx-auto grid grid-cols-4 px-2"
          style={{ maxWidth: 560, height: 62 }}
        >
          {NAV_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <Link
                key={tab.id}
                to={tab.to}
                aria-current={active ? 'page' : undefined}
                className="flex flex-col items-center justify-center gap-1 rounded-xl transition-colors"
                style={{
                  color: active ? 'var(--dice-clay)' : 'var(--dice-ink-muted)',
                  fontWeight: active ? 700 : 500,
                  fontSize: 11,
                }}
              >
                <Icon className="w-5 h-5" strokeWidth={active ? 2.4 : 1.9} />
                <span>{tab.label}</span>
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
