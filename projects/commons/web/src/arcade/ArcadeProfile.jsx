import React, {useCallback, useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {House, Moon, Sun} from 'lucide-react';
import PlayerAvatar from '../dice/components/PlayerAvatar.jsx';
import {useCommonsIdentity} from '../components/commonsIdentity.js';
import {useSupabase} from '../contexts/SupabaseContext';
import ArcadeName, {otherName} from './ArcadeName.jsx';
import ArcadeSubNav from './ArcadeSubNav';
import GameCover from './GameCover';
import PlayerCharacter from './PlayerCharacter.jsx';
import PortalLogo from './PortalLogo';
import {ArcadeAccount, SignInGate} from './ArcadeSignIn.jsx';
import {THEME_KEY, savedArcadeTheme} from './ArcadeSkeleton';
import {useArcadeRequest, usePageTitle} from './codLobby.jsx';
import {gameLink} from './games';
import {useArcadeCovers} from './guestCatalog';
import {TITLES as TETRIS_MODES, ago, clock, result as tetrisResult} from './RunHistory';
import {SAVED_RANKS} from './savedRanks';
import {useArcadeSession} from './useArcadeSession.js';
import './arcade.css';
import './arcade-profile.css';

const SHOWN = 8;
const OUTCOMES = {won: 'Won', lost: 'Lost', draw: 'Draw'};
const count = (value, one) => `${value.toLocaleString('en-US')} ${one}${value === 1 ? '' : 's'}`;

function gameCard(game, saved) {
  const decided = game.won + game.lost + game.drawn > 0;
  return {
    id: game.id, art: game.game, name: game.name, to: gameLink(game.game), rank: saved || game.rank,
    played: game.matches > 0 || Boolean(saved),
    stats: [
      ['Matches', game.matches || null],
      ['Won', decided ? game.won : null],
      ['Lost', decided ? game.lost : null],
      ['Best round', game.bests.round],
      ['Kills', saved?.kills ?? game.kills],
      ['Deaths', saved?.deaths ?? game.deaths],
      ['Most kills', game.best_kills],
      ['Best score', game.best_score],
    ].filter(([, value]) => value != null).map(([label, value]) => [label, value.toLocaleString('en-US')]),
  };
}

function tetrisCard({standings, runs}) {
  const {sprint, marathon, battle} = standings;
  return {
    id: 'rstris', art: 'rstris', name: 'Tetris Friends', to: gameLink('sprint'), played: runs.length > 0 || Object.keys(standings).length > 0,
    stats: [
      ['Sprint', sprint?.best_time_ms != null ? clock(sprint.best_time_ms) : null],
      ['Marathon', marathon?.best_score?.toLocaleString('en-US')],
      ['Battle rank', battle?.rank],
    ].filter(([, value]) => value != null),
  };
}

function matchLine(match) {
  const {round} = match.extras;
  return {
    id: match.id, at: Date.parse(match.ended_at) / 1000, result: match.result,
    outcome: OUTCOMES[match.result] || (round ? `Round ${round}` : 'Played'),
    name: match.name, where: `${match.map_label}, ${match.mode_label}`,
    facts: [
      match.kills != null && count(match.kills, 'kill'),
      match.deaths != null && count(match.deaths, 'death'),
      match.kills == null && match.score != null && count(match.score, 'point'),
    ].filter(Boolean),
  };
}

function tetrisLine(run) {
  const {value, detail} = tetrisResult(run);
  return {id: run.id, at: run.started_at, result: run.metrics.won ? 'won' : null, outcome: value, name: 'Tetris Friends',
    where: TETRIS_MODES[run.game] || run.game, facts: [detail].filter(Boolean)};
}

function Rank({rank}) {
  return <div className="profile-rank">
    <strong>{rank.prestige > 0 && `Prestige ${rank.prestige}, `}Level {rank.level}</strong>
    {rank.left > 0 && <span>{rank.left.toLocaleString('en-US')} XP to level {rank.level + 1}</span>}
    <progress aria-label="Progress to the next level" max={1} value={rank.fraction} />
  </div>;
}

function GameCard({card, cover}) {
  return <li className="profile-game">
    <GameCover game={{id: card.art, thumb_url: cover}} />
    <div className="profile-game-head">
      <h3><Link to={card.to}>{card.name}</Link></h3>
      {card.rank && <Rank rank={card.rank} />}
    </div>
    {card.stats.length > 0 && <dl>{card.stats.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
  </li>;
}

function RecentMatches({lines}) {
  const [all, setAll] = useState(false);
  const now = Date.now();
  return <section aria-labelledby="profile-recent">
    <h2 id="profile-recent">Recent matches</h2>
    <ol className="profile-matches">
      {(all ? lines : lines.slice(0, SHOWN)).map(line => <li key={line.id}>
        <strong data-result={line.result || undefined}>{line.outcome}</strong>
        <span><b>{line.name}</b><span>{line.where}</span></span>
        <span>{line.facts.map(fact => <span key={fact}>{fact}</span>)}</span>
        <time dateTime={new Date(line.at * 1000).toISOString()}>{ago(line.at, now)}</time>
      </li>)}
    </ol>
    {!all && lines.length > SHOWN && <button type="button" onClick={() => setAll(true)}>Show more</button>}
    <p className="profile-note">Results come from the game in your browser and are not verified.</p>
  </section>;
}

function Who({player, request}) {
  const {profile} = useCommonsIdentity();
  const [names, setNames] = useState({name: player.name, nickname: player.nickname || ''});
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(null);
  const realName = otherName(profile?.display_name, names.name);
  return <section className="profile-who">
    <PlayerCharacter url={player.character_url} size={72}>
      <PlayerAvatar profile={{...profile, display_name: names.name}} size={56} linkToProfile={false} />
    </PlayerCharacter>
    <div>
      <h2>{names.name}</h2>
      {realName && <p>{realName}{profile.username && ` · @${profile.username}`}</p>}
    </div>
    <button type="button" aria-expanded={renaming} onClick={() => setRenaming(!renaming)}>
      {names.nickname ? 'Change arcade name' : 'Pick an arcade name'}
    </button>
    {renaming && <ArcadeName request={request} value={names.nickname} draft={draft} onDraft={setDraft} onSaved={setNames} />}
  </section>;
}

function Profile({player, ranks, covers, request}) {
  const cards = [...player.games.map(game => gameCard(game, game.rank ? null : ranks[game.id])), tetrisCard(player.tetris)];
  const played = cards.filter(card => card.played);
  const unplayed = cards.filter(card => !card.played);
  const lines = [...player.recent.map(matchLine), ...player.tetris.runs.map(tetrisLine)].sort((a, b) => b.at - a.at);
  return <>
    <Who player={player} request={request} />
    {played.length > 0 ? <section aria-labelledby="profile-games">
      <h2 id="profile-games">Games</h2>
      <ul className="profile-games">{played.map(card => <GameCard key={card.id} card={card} cover={covers(card.art === 'rstris' ? 'sprint' : card.art)} />)}</ul>
      {unplayed.length > 0 && <p className="profile-unplayed">Not played yet: {unplayed.map(card => <Link key={card.id} to={card.to}>{card.name}</Link>)}</p>}
    </section> : <section className="profile-empty">
      <p>Finish a match in any game and it shows up here.</p>
      <Link className="home-play" to="/arcade">Choose a game</Link>
    </section>}
    {lines.length > 0 && <RecentMatches lines={lines} />}
  </>;
}

export default function ArcadeProfile() {
  const {supabase} = useSupabase();
  const session = useArcadeSession(supabase);
  const request = useArcadeRequest(supabase, 'Cozy Arcade');
  const covers = useArcadeCovers();
  const [theme, setTheme] = useState(savedArcadeTheme);
  const [loaded, setLoaded] = useState(null);
  const [error, setError] = useState('');
  const userId = session?.user?.id;
  usePageTitle('Your arcade profile');

  const load = useCallback(async () => {
    const ranks = Object.keys(SAVED_RANKS).map(id => SAVED_RANKS[id](request).then(rank => [id, rank]).catch(() => [id, null]));
    const [player, ...entries] = await Promise.all([request('player'), ...ranks]);
    return {player, ranks: Object.fromEntries(entries)};
  }, [request]);

  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!userId) return undefined;
    let live = true;
    setLoaded(null);
    setError('');
    load().then(next => {if (live) setLoaded(next);}).catch(err => {if (live) setError(err.message);});
    return () => {live = false;};
  }, [userId, load, attempt]);

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {localStorage.setItem(THEME_KEY, next);} catch {/* private window */}
  }

  return <main className="arcade" data-theme={theme} data-portal>
    <header className="arcade-bar">
      <a className="arcade-home" href="/"><House size={18} className="arcade-bar-icon" aria-hidden="true" /><span className="arcade-bar-label">Cozy Commons</span></a>
      <h1><Link to="/arcade"><PortalLogo /></Link></h1>
      <button type="button" className="arcade-theme-toggle" aria-pressed={theme === 'light'} onClick={toggleTheme}>
        {theme === 'dark' ? <><Sun size={15} aria-hidden="true" /><span className="arcade-bar-label">Light</span></> : <><Moon size={15} aria-hidden="true" /><span className="arcade-bar-label">Dark</span></>}
      </button>
      <ArcadeAccount />
    </header>
    <div className="arcade-portal">
      <ArcadeSubNav active="profile" />
      <div className="arcade-profile">
        {session === null ? <SignInGate title="Sign in to see your arcade profile">Your levels, best scores and recent matches are saved to your Cozy Commons account.</SignInGate>
          : error ? <div className="profile-empty"><p role="alert">{error}</p><button type="button" onClick={() => setAttempt(attempt + 1)}>Try again</button></div>
            : loaded ? <Profile player={loaded.player} ranks={loaded.ranks} covers={covers} request={request} />
              : <p className="profile-loading" role="status">Loading your profile…</p>}
      </div>
    </div>
  </main>;
}
