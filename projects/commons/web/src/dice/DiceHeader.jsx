import React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { BarChart3, Plus, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import SiteHeader from '../components/SiteHeader.jsx';
import { diceParentPath } from './diceBack.js';

export default function DiceHeader({ auth }) {
  const { user, signIn } = auth;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isSandbox = import.meta.env.VITE_DICE_LOCAL_HARNESS === 'true';
  const onPlayers = pathname.startsWith('/dice/leaderboard');
  const onStats = pathname.startsWith('/dice/stats');

  return (
    <div
      className="jk-dice-header w-full px-4 sm:px-6"
      style={{ background: 'var(--surface-page)' }}
    >
      <SiteHeader product="Dice" to="/dice" icon="🎲" backFallback={diceParentPath} onSignIn={signIn}
        accountItems={user ? [{ label: 'Dice profile', to: `/dice/profile/${user.id}` }, { label: 'Dice settings', to: '/dice/settings' }] : []}>
        {isSandbox && (
          <span
            className="jk-dice-sandbox-pill jk-label px-2 py-1 rounded-full"
            style={{ background: 'var(--accent-gold)', color: 'var(--ink-950)' }}
            title="Synthetic data in an isolated development environment"
          >
            Private sandbox
          </span>
        )}

        <div className="jk-dice-header-actions">
          <Button
            size="sm"
            variant="outline"
            className={`jk-dice-header-btn${onPlayers ? ' is-active' : ''}`}
            aria-current={onPlayers ? 'page' : undefined}
            onClick={() => navigate('/dice/leaderboard/elo')}
            aria-label="Players"
          >
            <Users className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Players</span>
          </Button>

          <Button
            size="sm"
            variant="outline"
            className={`jk-dice-header-btn${onStats ? ' is-active' : ''}`}
            aria-current={onStats ? 'page' : undefined}
            onClick={() => navigate('/dice/stats')}
            aria-label="Stats"
          >
            <BarChart3 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Stats</span>
          </Button>

          <Button
            size="sm"
            className="jk-dice-header-btn jk-dice-header-cta"
            onClick={() => (user ? navigate('/dice/live') : signIn())}
          >
            <Plus className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Start Match</span>
          </Button>
        </div>
      </SiteHeader>
    </div>
  );
}
