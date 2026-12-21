import React from 'react';
import { Navigate, Routes, Route, useLocation, useMatch, useNavigate } from 'react-router-dom';
import DiceHeader from './DiceHeader.jsx';
import { useDiceAuth } from './useDiceAuth.js';
import { claimDiceResources } from './resourceCache.js';
import Home from './pages/Home.jsx';
import MatchHistory from './pages/MatchHistory.jsx';
import EloLeaderboard from './pages/EloLeaderboard.jsx';
import SelfSinkLeaderboard from './pages/SelfSinkLeaderboard.jsx';
import SinkLeaderboard from './pages/SinkLeaderboard.jsx';
import PlayerProfile from './pages/PlayerProfile.jsx';
import GameDetail from './pages/GameDetail.jsx';
import LogMatch from './pages/LogMatch.jsx';
import EloExplainer from './pages/EloExplainer.jsx';
import Tournaments from './pages/Tournaments.jsx';
import TournamentDetail from './pages/TournamentDetail.jsx';
import TournamentForm from './pages/TournamentForm.jsx';
import LiveLobby from './pages/LiveLobby.jsx';
import LiveGame from './pages/LiveGame.jsx';
import VirtualDice from './pages/VirtualDice.jsx';
import Stats from './pages/Stats.jsx';
import DuoDetail from './pages/DuoDetail.jsx';
import StreakDetail from './pages/StreakDetail.jsx';
import Settings from './pages/Settings.jsx';
import DiceV2App from './v2/DiceV2App.jsx';
import { canToggleDiceV2, useDiceV2Flag } from './v2/flag.js';
import './dice-theme.css';

export default function DiceApp() {
  const auth = useDiceAuth();
  const demo = useMatch('/dice/demo');
  const liveGame = useMatch('/dice/live/:matchId');
  const { enabled: v2Enabled, classic, setEnabled: setV2Enabled } = useDiceV2Flag({ game: Boolean(demo || liveGame) });
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const authScope = auth.user?.id || 'anonymous';
  // During render, before any page in this scope reads the cache.
  claimDiceResources(authScope);
  const switchToClassic = () => {
    setV2Enabled(false);
    if (
      pathname.startsWith('/dice/ranks')
      || pathname.startsWith('/dice/you')
    ) {
      navigate('/dice', { replace: true });
    }
  };
  const privateRoute = (element) => {
    if (auth.loading) return null;
    return auth.token && auth.profile ? element : <Navigate replace to="/dice" />;
  };
  if (demo || (liveGame ? !classic : v2Enabled)) {
    const app = <DiceV2App auth={auth} onSwitchClassic={switchToClassic} />;
    return liveGame && !v2Enabled ? privateRoute(app) : app;
  }
  return (
    <div className="jk-dice min-h-screen">
      <DiceHeader auth={auth} onEnableV2={canToggleDiceV2(auth) ? () => setV2Enabled(true) : null} />
      {/* Keyed by path so each page eases in on navigation (a query-string change such as a Stats tab does not). */}
      <div key={pathname} className="jk-route-enter">
      <Routes key={authScope}>
        <Route index element={<Home auth={auth} />} />
        <Route path="players" element={<Navigate replace to="/dice/leaderboard/elo" />} />
        <Route path="history" element={<MatchHistory />} />
        <Route path="stats" element={auth.loading ? null : <Stats auth={auth} />} />
        <Route path="stats/duos/:duoId" element={privateRoute(<DuoDetail auth={auth} />)} />
        <Route path="stats/streaks/:userId" element={auth.loading ? null : <StreakDetail auth={auth} />} />
        <Route path="leaderboard/elo" element={<EloLeaderboard auth={auth} />} />
        <Route path="leaderboard/self-sinks" element={<SelfSinkLeaderboard auth={auth} />} />
        <Route path="leaderboard/sinks" element={<SinkLeaderboard auth={auth} />} />
        <Route path="profile/:userId" element={<PlayerProfile auth={auth} />} />
        <Route path="game/:gameId" element={<GameDetail auth={auth} />} />
        <Route path="log" element={<LogMatch auth={auth} />} />
        <Route path="game/:gameId/edit" element={<LogMatch auth={auth} editMode />} />
        <Route path="elo-explained" element={<EloExplainer />} />
        <Route path="tournaments" element={<Tournaments auth={auth} />} />
        <Route path="tournament/new" element={<TournamentForm auth={auth} />} />
        <Route path="tournament/:tournamentId" element={<TournamentDetail auth={auth} />} />
        <Route path="tournament/:tournamentId/virtual" element={privateRoute(<VirtualDice auth={auth} />)} />
        <Route path="tournament/:tournamentId/edit" element={<TournamentForm auth={auth} editMode />} />
        <Route path="live" element={privateRoute(<LiveLobby auth={auth} />)} />
        <Route path="live/:matchId" element={privateRoute(<LiveGame auth={auth} />)} />
        <Route path="settings" element={privateRoute(<Settings auth={auth} />)} />
        <Route path="*" element={<Navigate replace to="/dice" />} />
      </Routes>
      </div>
    </div>
  );
}
