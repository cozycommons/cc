import React from 'react';
import { Navigate, Route, Routes, useParams } from 'react-router-dom';
import { Empty, LoadingSkeleton } from './components/Primitives.jsx';
import LiveRefereeView from './live/LiveRefereeView.jsx';
import { useDemoLiveController } from './live/useDemoLiveController.js';
import { useServerLiveController } from './live/useServerLiveController.js';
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

export default function DiceV2App({ auth }) {
  const authScope = auth.user?.id || 'anonymous';
  return (
    <div className="commons-theme dice-v2">
      <Routes key={authScope}>
        <Route path="live/:matchId" element={<ServerLiveRoute auth={auth} />} />
        <Route path="demo" element={<DemoLiveRoute />} />
        <Route path="*" element={<Navigate replace to="/dice" />} />
      </Routes>
    </div>
  );
}
