import React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { formatMapTitle } from './coachMaps.js';
import { ReviewMarks } from './TapeReview.jsx';
import { comparisonText, evidence, sample } from './tapeEvidence.js';

export function valueOf(value, unit = '') {
  if (!Number.isFinite(value)) return '–';
  return (unit === '%' || unit === 'ms' ? Math.round(value) : +value.toFixed(2)) + unit;
}

function dateOf(game) {
  return game.played_at ? new Date(game.played_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '–';
}

function gameStats(game) {
  const board = game.scoreboard;
  const rounds = board?.timeline;
  const scored = rounds?.length && rounds.every(r => r.won != null);
  const wins = scored && rounds.filter(r => r.won).length;
  const losses = scored && rounds.length - wins;
  return {
    kills: board?.kills ?? game.kills, deaths: board?.deaths ?? game.deaths,
    assists: board?.assists, acs: board?.acs, kast: board?.kast, adr: board?.adr,
    hs: board?.hs ?? (!board || board.recorded_only ? game.headshot_pct : null),
    fk: rounds?.length ? rounds.filter(r => r.fk).length : null,
    fd: rounds?.length ? rounds.filter(r => r.fd).length : null,
    result: scored ? `${wins > losses ? 'W' : wins < losses ? 'L' : 'D'} ${wins}-${losses}` : '–',
  };
}

function totals(rows) {
  const total = {};
  for (const key of ['kills', 'deaths', 'assists', 'fk', 'fd', 'acs', 'kast', 'adr', 'hs']) {
    if (!rows.every(row => Number.isFinite(row[key]))) continue;
    const sum = rows.reduce((n, row) => n + row[key], 0);
    total[key] = ['acs', 'kast', 'adr', 'hs'].includes(key) ? sum / rows.length : sum;
  }
  const count = letter => rows.filter(row => row.result.startsWith(letter)).length;
  total.result = count('–') ? '–' : `${count('W')}W ${count('L')}L` + (count('D') ? ` ${count('D')}D` : '');
  return total;
}

function comparison(game, habit) {
  if (!habit || !game) return habit;
  if (habit.id.startsWith('mech-')) return game.mechanics?.[habit.id.slice(5)];
  const rate = game.rates?.[habit.id.slice(5)];
  if (!rate?.you[1] || !rate?.lobby[1]) return null;
  return { p: rate.p, n: rate.you[1], you: 100 * rate.you[0] / rate.you[1], lobby: 100 * rate.lobby[0] / rate.lobby[1] };
}

function HabitCell({ game, habit }) {
  if (game && !game.has_replay) return 'no replay';
  const pair = comparison(game, habit);
  if (!Number.isFinite(pair?.you) || !Number.isFinite(pair.lobby) || !pair.n || !Number.isFinite(pair.p)) return '–';
  const max = Math.max(habit.domain[1], pair.you, pair.lobby);
  const ratio = v => (max > 0 ? Math.max(0, Math.min(max, v)) / max : 0);
  return (
    <span className="loop-pair">
      <svg viewBox="0 0 120 16" width="108" aria-hidden="true">
        <path d="M0 8H120" stroke="var(--commons-track)" strokeWidth="2" />
        <rect x={114 * ratio(pair.lobby) + 2} y="1" width="2" height="14" fill="var(--muted-foreground)" />
        <circle cx={114 * ratio(pair.you) + 3} cy="8" r="4" fill="var(--coach-terra)" />
      </svg>
      <span><b>{valueOf(pair.you, habit.unit)}</b> vs {valueOf(pair.lobby, habit.unit)}
        <small>{comparisonText(pair.p, pair.n)}</small>
      </span>
    </span>
  );
}

function Stats({ row, habit, game }) {
  const delta = row.kills == null || row.deaths == null ? NaN : row.kills - row.deaths;
  return (
    <>
      <td data-result={game && row.result[0]}>{row.result}</td>
      <td><b>{valueOf(row.acs)}</b></td>
      <td>{valueOf(row.kills)}</td><td>{valueOf(row.deaths)}</td><td>{valueOf(row.assists)}</td>
      <td data-result={delta < 0 ? 'L' : delta > 0 ? 'W' : undefined}>{delta > 0 && '+'}{valueOf(delta)}</td>
      <td>{valueOf(row.kast, '%')}</td><td>{valueOf(row.adr)}</td><td>{valueOf(row.hs, '%')}</td>
      <td>{valueOf(row.fk)}</td><td>{valueOf(row.fd)}</td>
      <td><HabitCell game={game} habit={habit} /></td>
    </>
  );
}

function Rounds({ game, onOpenMatch, onOpenRound }) {
  const rounds = game.scoreboard?.timeline;
  const playable = Boolean(game.has_replay);
  return (
    <div className="loop-rounds">
      {playable && onOpenMatch ? (
        <button
          type="button"
          className="loop-round-game"
          onClick={() => onOpenMatch(game)}
          title={`Open ${formatMapTitle(game.map_id)} in 3D`}
        >
          {dateOf(game)} {formatMapTitle(game.map_id)} · {game.agent || '–'}
        </button>
      ) : (
        <span>{dateOf(game)} {formatMapTitle(game.map_id)} · {game.agent || '–'}</span>
      )}
      <div>
        {!rounds?.length && (game.has_replay ? 'Round details unavailable' : 'no replay')}
        {rounds?.map((r, i) => {
          const result = r.won == null ? 'unknown' : r.won ? 'won' : 'lost';
          const title = [`Round ${i + 1} · ${result}`, `${r.k} kill${r.k === 1 ? '' : 's'}`,
            r.d && 'you died', r.fk && 'first kill', r.fd && 'first death'].filter(Boolean).join(' · ');
          if (playable && onOpenRound) {
            return (
              <button
                key={i}
                type="button"
                className="loop-round is-interactive"
                data-round={result}
                data-first={r.fk ? 'kill' : r.fd ? 'death' : undefined}
                aria-label={`${title} — open in 3D`}
                title={`${title} · Click to open in 3D`}
                onClick={() => onOpenRound(game, i)}
              >
                <b>{r.k || ''}</b>{Boolean(r.d) && <span>✕</span>}
              </button>
            );
          }
          return (
            <span key={i} className="loop-round" data-round={result} data-first={r.fk ? 'kill' : r.fd ? 'death' : undefined}
              role="img" aria-label={title} title={title}>
              <b>{r.k || ''}</b>{Boolean(r.d) && <span>✕</span>}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function Takeaway({ item }) {
  return (
    <article>
      <strong>{item.label}</strong>
      <p>{item.id === 'Opening duels' ? `${item.won} first kills, ${item.lost} first deaths`
        : item.id === 'Rounds' ? `${item.won} rounds won, ${item.lost} lost`
        : `${valueOf(item.you, item.unit)} vs lobby ${valueOf(item.lobby, item.unit)}`}</p>
      <small title={item.won != null ? 'Two-sided test against a 50% win rate'
        : item.games ? 'Fisher’s exact test against lobby fights' : 'Sign test across games without ties'}>
        {sample(item.p, item.n)} {item.games ? 'fights' : item.won != null ? '' : 'games'}
      </small>{' '}<Badge variant="outline">{evidence(item.p)}</Badge>
    </article>
  );
}

export default function TapeWeek({ insights, habit, marks, open, onOpenMatch, onOpenRound, trends, analyzing, analyze }) {
  const { week } = insights;
  const games = (insights.trends || []).filter(g => week?.ids?.includes(g.match_id));
  if (!games.length) return <Card className="tape-loop">Analyze a match to see your week.</Card>;
  const missing = games.filter(game => game.has_replay && !game.scoreboard);
  const rows = games.map(gameStats);
  const total = totals(rows);
  const cards = [habit, ...week.takeaways.filter(t => t.won != null), ...week.takeaways.filter(t => t.id !== habit?.id && t.won == null)]
    .filter(item => item?.n).slice(0, 3);
  return (
    <Card className="tape-loop">
      <div className="loop-heading">
        <h2>Retro · last {games.length} {week.ranked ? 'ranked' : 'analyzed'} · {dateOf(games[0])} – {dateOf(games.at(-1))}</h2>
        <Button variant="outline" size="sm" onClick={trends}>Trends</Button>
      </div>
      <h3>{total.result} · {valueOf(total.acs)} ACS · {total.deaths && total.kills != null ? (total.kills / total.deaths).toFixed(2) : '–'} K/D · {valueOf(total.kast, '%')} KAST</h3>
      <div className="loop-sheet" role="region" aria-label="Game statistics" tabIndex={0}>
        <table>
          <thead><tr>{['Date', 'Map', 'Agent', 'Result', 'ACS', 'K', 'D', 'A', '+/−', 'KAST', 'ADR', 'HS%', 'FK', 'FD',
            (habit?.id === 'rate-head_height' ? 'Head height' : habit?.label || 'Habit') + ' · you vs lobby'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>{games.map((game, i) => (
            <tr key={game.match_id} className={game.has_replay && onOpenMatch ? 'is-playable-row' : undefined}>
              <td>{dateOf(game)}</td>
              <td>
                {game.has_replay && onOpenMatch ? (
                  <button
                    type="button"
                    className="loop-row-link"
                    onClick={() => onOpenMatch(game)}
                    title={`Open ${formatMapTitle(game.map_id)} in 3D Fight Study`}
                  >
                    {formatMapTitle(game.map_id)}
                  </button>
                ) : formatMapTitle(game.map_id)}
              </td>
              <td>{game.agent || '–'}</td>
              <Stats row={rows[i]} game={game} habit={habit} />
            </tr>
          ))}</tbody>
          <tfoot><tr><td colSpan={3}>{games.length} {games.length === 1 ? 'game' : 'games'}</td><Stats row={total} habit={habit} /></tr></tfoot>
        </table>
      </div>
      {games.some(g => !g.scoreboard || g.scoreboard.recorded_only) && (
        <small>Dashes mark stats missing from the recording.</small>
      )}
      {!!missing.length && (
        <div className="loop-actions">
          <Button variant="outline" disabled={analyzing} onClick={() => analyze(missing)}>
            {analyzing ? 'Analyzing…' : 'Refresh round and height data'}
          </Button>
        </div>
      )}
      <h2>Rounds {onOpenRound ? <small className="loop-subhint">· click any round to jump into 3D</small> : null}</h2>
      <div className="loop-legend">
        <span data-round="won">round won</span><span data-round="lost">round lost</span>
        <span>number = your kills</span><span>✕ = you died</span>
        <span data-first="kill">first kill</span><span data-first="death">first death</span>
      </div>
      {games.map(game => <Rounds key={game.match_id} game={game} onOpenMatch={onOpenMatch} onOpenRound={onOpenRound} />)}
      {!!cards.length && <><h2>What the week says</h2>
        <div className="loop-cards">{cards.map(item => <Takeaway key={item.id} item={item} />)}</div></>}
      <ReviewMarks marks={marks} reels={insights.reels} open={open} />
    </Card>
  );
}
