import {useMemo, useState} from 'react';
import {SegmentedControl, SegmentedControlItem} from '@/components/ui/segmented-control';
import {ago} from '../RunHistory';
import {GAME_META, buildFormPips} from './profileData.js';

const SHOWN = 8;

export function RecentActivity({lines, now = Date.now()}) {
  const [filter, setFilter] = useState('all');
  const [showAll, setShowAll] = useState(false);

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

  if (!Array.isArray(lines) || lines.length === 0) return null;

  const activeFilter = filter === 'all' || gamesPresent.some(game => game.id === filter) ? filter : 'all';
  const filtered = activeFilter === 'all'
    ? lines
    : lines.filter(line => (line.titleId || line.gameId) === activeFilter);
  const visible = showAll ? filtered : filtered.slice(0, SHOWN);
  const formPips = buildFormPips(filtered, 12);

  return <section className="profile-recent" aria-labelledby="profile-recent">
    <div className="profile-recent-head">
      <h2 id="profile-recent">Recent matches</h2>
      {formPips.length > 0 && <div className="profile-form-strip" aria-label="Recent form">
        {formPips.map(pip => <span
          key={pip.id}
          className="profile-form-pip"
          data-tone={pip.tone}
          title={pip.title}
        >
          {pip.label}
        </span>)}
      </div>}
    </div>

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

    <ol className="profile-matches">
      {visible.map(line => <li
        key={line.id}
        data-game={line.titleId || line.gameId}
        data-best={line.isBest ? 'true' : undefined}
      >
        <strong data-result={line.result || undefined}>{line.outcome}</strong>
        <span><b>{line.name}</b><span>{line.where}</span></span>
        <span>{line.facts.map(fact => <span key={fact}>{fact}</span>)}</span>
        <time dateTime={new Date(line.at * 1000).toISOString()}>{ago(line.at, now)}</time>
      </li>)}
    </ol>

    {!showAll && filtered.length > SHOWN && <button type="button" onClick={() => setShowAll(true)}>
      Show more
    </button>}
    <p className="profile-note">Results come from the game in your browser and are not verified.</p>
  </section>;
}

export default RecentActivity;
