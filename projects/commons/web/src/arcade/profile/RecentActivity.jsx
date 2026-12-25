import {memo, useMemo, useState} from 'react';
import {Link} from 'react-router-dom';
import {ChevronDown, Play, Search} from 'lucide-react';
import {SegmentedControl, SegmentedControlItem} from '@/components/ui/segmented-control';
import {ago} from '../RunHistory';
import {GameLogo} from './GameLogo.jsx';
import {GAME_META} from './profileData.js';

const SHOWN = 8;

function ActivityRhythm({rhythm}) {
  if (!rhythm || !Array.isArray(rhythm.days) || rhythm.days.length === 0) return null;
  const ariaSummary = `Last ${rhythm.windowDays} days: ${rhythm.activeDays} active days, ${rhythm.totalSessions} matches`;
  return <div className="profile-rhythm-block">
    <div className="profile-rhythm-head">
      <span className="profile-rhythm-label">Last {rhythm.windowDays} days</span>
      <span className="profile-rhythm-meta">
        {rhythm.activeDays} active {rhythm.activeDays === 1 ? 'day' : 'days'}
        {rhythm.currentStreak > 1 ? ` · ${rhythm.currentStreak}d streak` : ''}
      </span>
    </div>
    <div className="profile-rhythm" role="img" aria-label={ariaSummary}>
      {rhythm.days.map(day => <span
        key={day.date}
        className="profile-rhythm-cell"
        data-level={day.level}
        title={day.count > 0
          ? `${day.date}: ${day.count} ${day.count === 1 ? 'match' : 'matches'}${day.topGame ? ` (${GAME_META[day.topGame]?.short || day.topGame})` : ''}`
          : `${day.date}: No matches`}
      />)}
    </div>
  </div>;
}

function MatchDetailCard({line}) {
  const detail = line.detail || {};
  const extras = detail.extras || {};
  const short = GAME_META[line.titleId || line.gameId]?.short || line.name;
  const chips = [
    detail.duration && ['Duration', detail.duration],
    detail.kd && ['K/D', detail.kd],
    detail.score != null && ['Score', detail.score.toLocaleString('en-US')],
    extras.headshots > 0 && ['Headshots', extras.headshots.toLocaleString('en-US')],
    extras.revives > 0 && ['Revives', extras.revives.toLocaleString('en-US')],
    extras.captures > 0 && ['Captures', extras.captures.toLocaleString('en-US')],
    extras.streak > 0 && ['Best streak', String(extras.streak)],
    extras.opponent && ['Opponent', extras.opponent],
    extras.kos != null && ['KOs', String(extras.kos)],
    extras.lines != null && ['Lines', String(extras.lines)],
  ].filter(Boolean);

  return <div className="profile-match-card">
    <div className="profile-match-card-chips">
      {line.isBest && <span className="profile-match-chip" data-best="true">Personal best</span>}
      {chips.map(([label, value]) => <span key={label} className="profile-match-chip">
        <span>{label}</span>
        <strong>{value}</strong>
      </span>)}
      {line.iso && <span className="profile-match-chip">
        <span>Logged</span>
        <strong>{new Date(line.iso).toLocaleDateString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})}</strong>
      </span>}
    </div>
    {detail.playTo && <Link className="profile-match-play" to={detail.playTo}>
      <Play size={12} aria-hidden="true" />
      <span>Play {short}</span>
    </Link>}
  </div>;
}

export const RecentActivity = memo(function RecentActivity({lines, rhythm, now}) {
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState('newest'); // 'newest' | 'best'
  const [showAll, setShowAll] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const effectiveNow = useMemo(() => now ?? Date.now(), [now]);

  const gamesPresent = useMemo(() => {
    const seen = new Map();
    for (const line of lines || []) {
      const id = line.titleId || line.gameId;
      if (id && !seen.has(id)) {
        seen.set(id, GAME_META[id]?.short || line.name);
      }
    }
    return [...seen.entries()].map(([id, label]) => ({id, label}));
  }, [lines]);

  const activeFilter = filter === 'all' || gamesPresent.some(game => game.id === filter) ? filter : 'all';

  const showToolbar = Array.isArray(lines) && lines.length >= 4;

  const filtered = useMemo(() => {
    if (!Array.isArray(lines)) return [];
    const q = showToolbar ? query.trim().toLowerCase() : '';
    const list = lines.filter(line => {
      if (activeFilter !== 'all' && (line.titleId || line.gameId) !== activeFilter) return false;
      if (!q) return true;
      return `${line.name} ${line.where} ${line.outcome} ${line.facts.join(' ')}`.toLowerCase().includes(q);
    });
    if (sortBy === 'best') {
      return [...list].sort((a, b) => {
        if (a.isBest !== b.isBest) return a.isBest ? -1 : 1;
        const winA = a.result === 'won' ? 1 : 0;
        const winB = b.result === 'won' ? 1 : 0;
        if (winA !== winB) return winB - winA;
        return (b.sortScore || 0) - (a.sortScore || 0) || b.at - a.at;
      });
    }
    return list;
  }, [lines, activeFilter, query, sortBy, showToolbar]);

  if (!Array.isArray(lines) || lines.length === 0) return null;

  const visible = showAll ? filtered : filtered.slice(0, SHOWN);

  return <section className="profile-recent" aria-labelledby="profile-recent">
    <div className="profile-recent-head">
      <h2 id="profile-recent">Recent matches</h2>
      {gamesPresent.length > 1 && <div className="profile-recent-filter">
        <SegmentedControl
          className="profile-match-filter"
          aria-label="Filter matches by game"
          value={activeFilter}
          onValueChange={next => {
            if (next) {
              setFilter(next);
              setShowAll(false);
            }
          }}
        >
          <SegmentedControlItem value="all">All</SegmentedControlItem>
          {gamesPresent.map(game => <SegmentedControlItem key={game.id} value={game.id}>
            {game.label}
          </SegmentedControlItem>)}
        </SegmentedControl>
      </div>}
    </div>

    <ActivityRhythm rhythm={rhythm} />

    {showToolbar && <div className="profile-log-toolbar">
      <label className="profile-log-search-wrap">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          className="profile-log-search"
          placeholder="Filter map, mode, game…"
          aria-label="Search recent matches"
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setShowAll(false);
          }}
        />
      </label>
      <div className="profile-log-sort" role="group" aria-label="Sort matches">
        <button type="button" aria-pressed={sortBy === 'newest'} onClick={() => setSortBy('newest')}>Newest</button>
        <button type="button" aria-pressed={sortBy === 'best'} onClick={() => setSortBy('best')}>Best</button>
      </div>
    </div>}

    <ol className="profile-matches">
      {visible.map(line => {
        const isExpanded = expandedId === line.id;
        return <li
          key={line.id}
          data-game={line.titleId || line.gameId}
          data-best={line.isBest ? 'true' : undefined}
          data-expanded={isExpanded ? 'true' : undefined}
        >
          <strong data-result={line.result || undefined}>{line.outcome}</strong>
          <span className="profile-match-title">
            <GameLogo game={line.titleId || line.gameId} size={20} />
            <span className="profile-match-text"><b>{line.name}</b><span>{line.where}</span></span>
          </span>
          <span className="profile-match-facts">{line.facts.map(fact => <span key={fact}>{fact}</span>)}</span>
          <time dateTime={line.iso || undefined}>{ago(line.at, effectiveNow)}</time>
          <button
            type="button"
            className="profile-match-expand"
            aria-expanded={isExpanded}
            aria-label={isExpanded ? `Hide details for ${line.name}` : `Show details for ${line.name}`}
            onClick={() => setExpandedId(cur => (cur === line.id ? null : line.id))}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          {isExpanded && <MatchDetailCard line={line} />}
        </li>;
      })}
    </ol>

    {filtered.length === 0 && <p className="profile-log-empty">No matches match "{query.trim()}".</p>}

    {!showAll && filtered.length > SHOWN && <button type="button" onClick={() => setShowAll(true)}>
      Show more
    </button>}
    <p className="profile-note">Results come from the game in your browser and are not verified.</p>
  </section>;
});

export default RecentActivity;
