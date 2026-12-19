import React from 'react';
import { Navigate, Route, Routes, useParams } from 'react-router-dom';
import DiceV2Shell from './DiceV2Shell.jsx';
import { Empty, LoadingSkeleton } from './components/Primitives.jsx';
import LiveRefereeView from './live/LiveRefereeView.jsx';
import { useDemoLiveController } from './live/useDemoLiveController.js';
import { useServerLiveController } from './live/useServerLiveController.js';
import PlayPage from './pages/PlayPage.jsx';
import RanksPage from './pages/RanksPage.jsx';
import { EventDetailPage, EventsListPage } from './pages/EventsPage.jsx';
import YouPage from './pages/YouPage.jsx';
import GameDetailPage from './pages/GameDetailPage.jsx';
import LogMatchPage from './pages/LogMatchPage.jsx';
import './dice-v2.css';

function DemoLiveRoute() {
  const controller = useDemoLiveController({ targetScore: 5 });
  return <LiveRefereeView controller={controller} />;
}

function ServerLiveGame({ auth }) {
  const { matchId } = useParams();
  const controller = useServerLiveController({ matchId, auth });
  return <LiveRefereeView controller={controller} />;
}

function ServerLiveRoute({ auth }) {
  if (auth.loading) return <main className="dv-main"><LoadingSkeleton rows={5} /></main>;
  if (auth.token) return <ServerLiveGame auth={auth} />;
  return (
    <main className="dv-main">
      <Empty
        title="Sign in to watch this game"
        message="Live games are open to signed-in players."
        action={<button type="button" className="dv-btn dv-btn-primary" onClick={() => auth.signIn()}>Sign in</button>}
      />
    </main>
  );
}

export default function DiceV2App({ auth, onSwitchClassic }) {
  const authScope = auth.user?.id || 'anonymous';
  return (
    <div className="dice-v2">
      <Routes key={authScope}>
        <Route path="live/:matchId" element={<ServerLiveRoute auth={auth} />} />
        <Route path="demo" element={<DemoLiveRoute />} />
        <Route element={<DiceV2Shell auth={auth} />}>
          <Route index element={<PlayPage auth={auth} />} />
          <Route path="live" element={<PlayPage auth={auth} openStartByDefault />} />
          <Route path="history" element={<PlayPage auth={auth} />} />
          <Route path="log" element={<LogMatchPage auth={auth} />} />

          <Route path="ranks" element={<RanksPage auth={auth} />} />
          <Route path="stats" element={<RanksPage auth={auth} initialTab="streaks" />} />
          <Route path="stats/duos/:duoId" element={<RanksPage auth={auth} initialTab="duos" />} />
          <Route path="stats/streaks/:userId" element={<RanksPage auth={auth} initialTab="streaks" />} />
          <Route path="players" element={<Navigate replace to="/dice/ranks?tab=elo" />} />
          <Route path="leaderboard/elo" element={<RanksPage auth={auth} initialTab="elo" />} />
          <Route path="leaderboard/sinks" element={<RanksPage auth={auth} initialTab="sinks" />} />
          <Route path="leaderboard/self-sinks" element={<RanksPage auth={auth} initialTab="sinks" />} />
          <Route path="elo-explained" element={<RanksPage auth={auth} initialTab="elo" />} />

          <Route path="tournaments" element={<EventsListPage auth={auth} />} />
          <Route path="tournament/:tournamentId" element={<EventDetailPage auth={auth} />} />
          <Route path="tournament/:tournamentId/virtual" element={<EventDetailPage auth={auth} />} />

          <Route path="you" element={<YouPage auth={auth} onSwitchClassic={onSwitchClassic} />} />
          <Route path="settings" element={<YouPage auth={auth} onSwitchClassic={onSwitchClassic} />} />
          <Route path="profile/:userId" element={<YouPage auth={auth} onSwitchClassic={onSwitchClassic} />} />

          <Route path="game/:gameId" element={<GameDetailPage auth={auth} />} />
          <Route path="game/:gameId/edit" element={<LogMatchPage auth={auth} />} />

          <Route path="*" element={<Navigate replace to="/dice" />} />
        </Route>
      </Routes>
    </div>
  );
}
