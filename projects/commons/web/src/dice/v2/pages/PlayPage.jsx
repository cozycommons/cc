import React, { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { diceV2Api, useDiceQuery } from '../client.js';
import { LiveGameCard } from '../components/Board.jsx';
import MatchList from '../components/MatchList.jsx';
import PhotoStrip from '../components/PhotoStrip.jsx';
import { BottomSheet, Empty, ErrorBanner, QueryState, SegmentedControl } from '../components/Primitives.jsx';
import RankedRow from '../components/RankedRow.jsx';
import TeamPicker from '../components/TeamPicker.jsx';
import { slotsFor, teamsAreComplete } from '../components/teamSlots.js';
import { newRequestKey } from '../format.js';

const FIRST_PAGE = 15;
const PAGE_STEP = 20;
const SLOTS = slotsFor('2v2');
const TARGET_OPTIONS = [5, 11].map((value) => ({ value, label: `First to ${value}` }));
const WIN_BY_OPTIONS = [1, 2].map((value) => ({ value, label: `Win by ${value}` }));

const BASE_RULES = {
  contract_version: 1,
  ruleset_version: 1,
  scoring_version: 1,
  call_policy: {
    low_call_deadline: 'before_surface_contact',
    low_call_exceptions: [],
    short_boundary: 'center_line_is_short',
    midline_remedy: 'consume_attempt',
    dispute_authority: 'teams_or_designated_referee',
    uncertain_call_remedy: 'retoss',
  },
};

function StartGameForm({ auth }) {
  const navigate = useNavigate();
  const [players, setPlayers] = useState([null, null, null, null]);
  const [ranked, setRanked] = useState(true);
  const [target, setTarget] = useState(5);
  const [winBy, setWinBy] = useState(1);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState(null);
  const requestKey = useRef(newRequestKey());
  const ready = teamsAreComplete(SLOTS, players);

  const start = async (event) => {
    event.preventDefault();
    if (!ready || starting) return;
    setStarting(true);
    setError(null);
    const ids = players.map((player) => player.user_id);
    try {
      const created = await diceV2Api.createLiveGame(auth.token, {
        team_order: ['blue', 'clay'],
        teams: { blue: ids.slice(0, 2), clay: ids.slice(2) },
        rules_snapshot: { ...BASE_RULES, target_score: target, win_by: winBy },
        ranked,
      }, requestKey.current);
      navigate(`/dice/live/${created.id}`);
    } catch (failure) {
      setError(failure);
      setStarting(false);
    }
  };

  const changeAnd = (setter) => (value) => {
    requestKey.current = newRequestKey();
    setter(value);
  };

  return (
    <form className="dv-stack-md" onSubmit={start}>
      <TeamPicker slots={SLOTS} players={players} onChangePlayers={changeAnd(setPlayers)} />
      <SegmentedControl role="radiogroup" ariaLabel="Play to" options={TARGET_OPTIONS} value={target} onChange={changeAnd(setTarget)} />
      <SegmentedControl role="radiogroup" ariaLabel="Win by" options={WIN_BY_OPTIONS} value={winBy} onChange={changeAnd(setWinBy)} />
      <RankedRow ranked={ranked} onChange={changeAnd(setRanked)} />
      <ErrorBanner error={error} title="Couldn’t start the game" />
      <button type="submit" disabled={!ready || starting} className="dv-btn dv-btn-primary dv-btn-lg dv-btn-block">
        {starting ? 'Starting…' : 'Start game'}
      </button>
    </form>
  );
}

export default function PlayPage({ auth, openStartByDefault = false }) {
  const navigate = useNavigate();
  const [startOpen, setStartOpen] = useState(openStartByDefault);
  const [gameLimit, setGameLimit] = useState(FIRST_PAGE);
  const viewer = auth.user?.id || 'anon';
  const isPlayer = Boolean(auth.token && auth.profile);

  const liveQuery = useDiceQuery(
    'live',
    `ongoing:${viewer}`,
    ({ signal }) => diceV2Api.getLiveGames(auth.token, { signal }),
    { enabled: isPlayer },
  );
  const gamesQuery = useDiceQuery(
    'games',
    `recent:${gameLimit}:${viewer}`,
    ({ signal }) => diceV2Api.getGames(gameLimit, 0, auth.token, { signal }),
  );
  const photosQuery = useDiceQuery(
    'photos',
    'recent:20',
    ({ signal }) => diceV2Api.getPhotos(20, auth.token, { signal }),
  );

  const liveGames = liveQuery.data || [];
  const games = gamesQuery.data || [];
  const photos = photosQuery.data || [];
  const ifSignedIn = (action) => () => (isPlayer ? action() : auth.signIn());

  return (
    <div className="dv-stack dv-has-dock">
      <div className="dv-stack-sm">
        <ErrorBanner error={liveQuery.error} title="Couldn’t load live games" onRetry={liveQuery.reload} />
        {liveGames.map((game) => <LiveGameCard key={game.id} game={game} />)}
      </div>

      {photos.length > 0 && (
        <section className="dv-section" aria-label="Photos">
          <h2 className="dv-h2">Photos</h2>
          <PhotoStrip photos={photos} />
        </section>
      )}

      <section className="dv-section" aria-label="Matches">
        <h2 className="dv-h2">Matches</h2>
        <QueryState
          query={gamesQuery}
          errorTitle="Couldn’t load matches"
          isEmpty={games.length === 0}
          empty={<Empty title="No matches yet" message="Start a game or log a result, and it lands here." />}
        >
          <MatchList games={games} photos={photos} />
          {games.length >= gameLimit && (
            <button type="button" className="dv-btn dv-btn-tonal dv-btn-block" style={{ marginTop: 16 }} onClick={() => setGameLimit((limit) => limit + PAGE_STEP)}>
              Show older matches
            </button>
          )}
        </QueryState>
      </section>

      <div className="dv-dock">
        <div className="dv-dock-inner">
          <button type="button" className="dv-btn dv-btn-tonal dv-btn-lg" onClick={ifSignedIn(() => navigate('/dice/log'))}>Log a result</button>
          <button type="button" className="dv-btn dv-btn-primary dv-btn-lg" onClick={ifSignedIn(() => setStartOpen(true))}>Start a game</button>
        </div>
      </div>

      <BottomSheet open={startOpen && isPlayer} onClose={() => setStartOpen(false)} title="Start a game">
        <StartGameForm auth={auth} />
      </BottomSheet>
    </div>
  );
}
