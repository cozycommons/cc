import {memo, useMemo, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {ChevronDown, Play} from 'lucide-react';
import GameCover from '../GameCover';
import {STREAKS as MW3_STREAKS, WEAPONS as MW3_WEAPONS} from '../mw3Progress.js';
import {MISSIONS as OPENBF_MISSIONS} from '../openbfStory.js';
import {ago, clock} from '../RunHistory';
import {GameLogo} from './GameLogo.jsx';
import {GAME_META, HALO_MISSION_ORDER} from './profileData.js';
import {UnplayedTray} from './TrophyShelf.jsx';

function RankBar({rank}) {
  return <div className="profile-rank">
    <strong>{rank.prestige > 0 && `Prestige ${rank.prestige}, `}Level {rank.level}</strong>
    {rank.left > 0 && <span>{rank.left.toLocaleString('en-US')} XP to level {rank.level + 1}</span>}
    <progress aria-label="Progress to the next level" max={1} value={rank.fraction} />
  </div>;
}

function WltBar({won, lost, drawn, winRate}) {
  const total = won + lost + drawn;
  if (total <= 0) return null;
  const winPct = (won / total) * 100;
  const drawPct = (drawn / total) * 100;
  const lossPct = (lost / total) * 100;
  return <div className="profile-wlt">
    <div className="profile-wlt-head">
      <span>{won}W–{lost}L{drawn > 0 ? `–${drawn}T` : ''}</span>
      {winRate && <strong>{winRate} win rate</strong>}
    </div>
    <div className="profile-wlt-bar" role="img" aria-label={`${won} wins, ${lost} losses${drawn > 0 ? `, ${drawn} ties` : ''}`}>
      {winPct > 0 && <span className="profile-wlt-win" style={{width: `${winPct}%`}} />}
      {drawPct > 0 && <span className="profile-wlt-draw" style={{width: `${drawPct}%`}} />}
      {lossPct > 0 && <span className="profile-wlt-loss" style={{width: `${lossPct}%`}} />}
    </div>
  </div>;
}

function formatMapMetric(entry) {
  const round = entry.round ?? entry.best_round ?? entry.extras?.round;
  if (round != null) return `Round ${round}`;
  if (entry.best_kills != null) return `${entry.best_kills.toLocaleString('en-US')} kills`;
  if (entry.kills != null) return `${entry.kills.toLocaleString('en-US')} kills`;
  if (entry.best_score != null) return `${entry.best_score.toLocaleString('en-US')} pts`;
  if (entry.score != null) return `${entry.score.toLocaleString('en-US')} pts`;
  if (entry.wins != null && entry.matches != null) return `${entry.wins}/${entry.matches} W`;
  return null;
}

function MapBestsList({maps, label = 'Best by map'}) {
  if (!Array.isArray(maps) || maps.length === 0) return null;
  return <div className="profile-artifact-block">
    <span className="profile-artifact-label">{label}</span>
    <div className="profile-map-bests">
      {maps.slice(0, 6).map((entry, index) => {
        const name = entry.map_label || entry.map || 'Map';
        const metric = formatMapMetric(entry);
        return <div key={`${entry.mode || ''}:${entry.map || name}-${index}`} className="profile-map-best">
          <span>{name}</span>
          {metric && <strong>{metric}</strong>}
        </div>;
      })}
    </div>
  </div>;
}

function Bo1Showcase({card}) {
  const cr = card.combatRecord || {};
  const codPoints = cr.points ?? card.rank?.points ?? null;
  const loadout = cr.loadout || cr.active_class || cr.class || null;
  const streaks = cr.killstreaks || cr.streaks || loadout?.killstreaks || [];
  const perks = loadout
    ? (Array.isArray(loadout.perks) ? loadout.perks : [loadout.perk1, loadout.perk2, loadout.perk3])
      .filter(value => value && value !== 'None')
    : [];
  const primaryLabel = loadout?.primary && loadout.primary !== 'None' ? loadout.primary : null;
  const secondaryLabel = loadout?.secondary && loadout.secondary !== 'None' ? loadout.secondary : null;
  const primaryAttachments = Array.isArray(loadout?.primary_attachments)
    ? loadout.primary_attachments.filter(Boolean)
    : typeof loadout?.primary_attachments === 'string' && loadout.primary_attachments && loadout.primary_attachments !== 'None'
      ? [loadout.primary_attachments]
      : loadout?.attachments
        ? (Array.isArray(loadout.attachments) ? loadout.attachments : [loadout.attachments])
        : [];
  const hasSummary = codPoints != null || card.won + card.lost + card.drawn > 0;
  const hasDetails = Boolean(loadout || streaks.length > 0 || card.mapBests.length > 0);
  if (!hasSummary && !hasDetails) return null;

  return <div className="profile-artifact" data-game="bo1">
    {hasSummary && <div className="profile-showcase-summary">
      {codPoints != null && <span className="profile-pill-stat">
        <span>COD Points</span>
        <strong>{codPoints.toLocaleString('en-US')}</strong>
      </span>}
      <WltBar won={card.won} lost={card.lost} drawn={card.drawn} winRate={card.winRate} />
    </div>}

    {loadout && <div className="profile-blueprint">
      <span className="profile-blueprint-title">{loadout.name || 'Active Class'}</span>
      <div className="profile-loadout-grid">
        {primaryLabel && <div className="profile-loadout-slot">
          <span>Primary</span>
          <strong>{primaryLabel}</strong>
          {primaryAttachments.length > 0 && <small>{primaryAttachments.join(' + ')}</small>}
          {loadout.primary_camo && loadout.primary_camo !== 'None' && <small>{loadout.primary_camo} camo</small>}
        </div>}
        {secondaryLabel && <div className="profile-loadout-slot">
          <span>Secondary</span>
          <strong>{secondaryLabel}</strong>
        </div>}
        {perks.length > 0 && <div className="profile-loadout-slot">
          <span>Perks</span>
          <strong>{perks.join(', ')}</strong>
        </div>}
        {streaks.length > 0 && <div className="profile-loadout-slot">
          <span>Killstreaks</span>
          <strong>{streaks.map(item => (typeof item === 'string' ? item : item.label)).filter(Boolean).join(', ')}</strong>
        </div>}
      </div>
    </div>}

    {!loadout && streaks.length > 0 && <div className="profile-artifact-block">
      <span className="profile-artifact-label">Killstreaks</span>
      <div className="profile-chip-row">
        {streaks.map(item => {
          const text = typeof item === 'string' ? item : item.label;
          return <span key={text} className="profile-pill-stat"><strong>{text}</strong></span>;
        })}
      </div>
    </div>}

    <MapBestsList maps={card.mapBests} />
  </div>;
}

function ZombiesShowcase({card}) {
  const bests = card.bests || {};
  const cr = card.combatRecord || {};
  const headshots = bests.headshots ?? cr.headshots ?? null;
  const revives = bests.revives ?? cr.revives ?? null;
  const peakPoints = bests.points ?? cr.points ?? null;
  const hasChips = headshots != null || revives != null || peakPoints != null;
  const maps = card.mapBests || [];
  if (!hasChips && maps.length === 0) return null;

  return <div className="profile-artifact profile-chalkboard" data-game="bo1-zm">
    {maps.length > 0 && <div className="profile-artifact-block">
      <span className="profile-chalk-heading">Map Best Rounds</span>
      <div className="profile-chalk-list">
        {maps.map((entry, index) => {
          const round = entry.round ?? entry.best_round ?? entry.extras?.round;
          const label = entry.map_label || entry.map || 'Map';
          const metric = round != null ? `Round ${round}` : formatMapMetric(entry);
          return <div key={`${entry.mode || ''}:${entry.map || label}-${index}`} className="profile-chalk-row">
            <span>{label}</span>
            {metric && <strong className="profile-chalk-round">{metric}</strong>}
          </div>;
        })}
      </div>
    </div>}

    {hasChips && <div className="profile-chalk-footer">
      {headshots != null && <span>Best headshots <strong>{headshots.toLocaleString('en-US')}</strong></span>}
      {revives != null && <span>Best revives <strong>{revives.toLocaleString('en-US')}</strong></span>}
      {peakPoints != null && <span>Peak points <strong>{peakPoints.toLocaleString('en-US')}</strong></span>}
    </div>}
  </div>;
}

function Mw3Showcase({card}) {
  const cr = card.combatRecord || {};
  const level = card.rank?.level ?? cr.level ?? null;
  const primary = cr.held?.label || cr.primary_label || cr.primary || card.rank?.held?.label || null;
  const weapons = cr.weapons || (level != null
    ? MW3_WEAPONS.map(item => ({...item, unlocked: level >= item.level}))
    : []);
  const streaks = cr.streaks || (level != null
    ? MW3_STREAKS.map(item => ({...item, unlocked: level >= item.level}))
    : []);

  if (!primary && weapons.length === 0 && card.mapBests.length === 0) return null;

  return <div className="profile-artifact" data-game="mw2">
    {primary && <div className="profile-chip-row">
      <span className="profile-pill-stat">
        <span>Equipped primary</span>
        <strong>{primary}</strong>
      </span>
    </div>}

    {(weapons.length > 0 || streaks.length > 0) && <div className="profile-arsenal">
      {weapons.length > 0 && <div className="profile-artifact-block">
        <span className="profile-artifact-label">Arsenal</span>
        <div className="profile-chip-row">
          {weapons.map(item => <span
            key={item.id || item.label}
            className="profile-unlock-chip"
            data-unlocked={item.unlocked ? 'true' : 'false'}
          >
            {item.label}
          </span>)}
        </div>
      </div>}
      {streaks.length > 0 && <div className="profile-artifact-block">
        <span className="profile-artifact-label">Killstreaks</span>
        <div className="profile-chip-row">
          {streaks.map(item => <span
            key={item.id || item.label}
            className="profile-unlock-chip"
            data-unlocked={item.unlocked ? 'true' : 'false'}
          >
            {item.label}
          </span>)}
        </div>
      </div>}
    </div>}

    <MapBestsList maps={card.mapBests} />
  </div>;
}

function TetrisShowcase({card}) {
  const standings = card.standings || {};
  const ranks = card.tetrisRanks || {};
  const rivals = card.tetrisRivals || [];
  const sprint = standings.sprint;
  const marathon = standings.marathon;
  const battle = standings.battle;

  const podiums = [
    sprint?.best_time_ms != null && {
      mode: 'sprint',
      label: 'Sprint',
      value: clock(sprint.best_time_ms),
      sub: sprint.runs_recorded ? `${sprint.runs_recorded} runs` : null,
      place: ranks.sprint ?? sprint.place ?? sprint.rank_place ?? null,
    },
    marathon?.best_score != null && {
      mode: 'marathon',
      label: 'Marathon',
      value: marathon.best_score.toLocaleString('en-US'),
      sub: marathon.best_level != null ? `Lv ${marathon.best_level}` : null,
      place: ranks.marathon ?? marathon.place ?? marathon.rank_place ?? null,
    },
    battle?.rank != null && {
      mode: 'battle',
      label: 'Battle rank',
      value: String(battle.rank),
      sub: battle.half_stars != null ? `${battle.half_stars / 2}★` : null,
      place: ranks.battle ?? battle.place ?? battle.rank_place ?? null,
    },
  ].filter(Boolean);

  if (podiums.length === 0 && rivals.length === 0) return null;

  return <div className="profile-artifact" data-game="rstris">
    {podiums.length > 0 && <dl className="profile-tetris-podiums">
      {podiums.map(item => <div key={item.mode} className="profile-podium-card" data-mode={item.mode}>
        <dt>{item.label}</dt>
        <dd>{item.value}</dd>
        {item.sub && <span className="profile-podium-sub">{item.sub}</span>}
        {item.place != null && <em className="profile-podium-rank">#{item.place}</em>}
      </div>)}
    </dl>}

    {rivals.length > 0 && <div className="profile-artifact-block">
      <span className="profile-artifact-label">Head-to-head rivals</span>
      <div className="profile-rivals-list">
        {rivals.slice(0, 4).map((rival, index) => {
          const name = rival.name || rival.username || 'Player';
          const record = `${rival.wins ?? 0}–${rival.losses ?? 0}${rival.draws > 0 ? `–${rival.draws}` : ''}`;
          return rival.username
            ? <Link key={rival.username} className="profile-rival-row" to={`/arcade/profile/${encodeURIComponent(rival.username)}`}>
              <span>{name}</span>
              <strong>{record}</strong>
            </Link>
            : <div key={`${name}-${index}`} className="profile-rival-row">
              <span>{name}</span>
              <strong>{record}</strong>
            </div>;
        })}
      </div>
    </div>}
  </div>;
}

function HaloShowcase({card}) {
  const completed = new Set(card.haloMissions || []);
  const mpMaps = (card.mapBests || []).filter(entry => entry.mode !== 'campaign');
  if (completed.size === 0 && mpMaps.length === 0) return null;

  return <div className="profile-artifact" data-game="halo-ce">
    {completed.size > 0 && <div className="profile-artifact-block">
      <div className="profile-campaign-head">
        <span className="profile-artifact-label">Campaign missions</span>
        <strong>{completed.size} of {HALO_MISSION_ORDER.length}</strong>
      </div>
      <div className="profile-mission-track" aria-label="Halo campaign missions">
        {HALO_MISSION_ORDER.map((mission, index) => {
          const done = completed.has(mission.id);
          return <span
            key={mission.id}
            className="profile-mission-pip"
            data-completed={done ? 'true' : 'false'}
            title={mission.label}
          >
            <em>{index + 1}</em>
            <span>{mission.short}</span>
          </span>;
        })}
      </div>
    </div>}

    <MapBestsList maps={mpMaps} label="Multiplayer map bests" />
  </div>;
}

function BattlefrontShowcase({card}) {
  const [showEmptyStory, setShowEmptyStory] = useState(false);
  const captures = card.bests?.captures ?? card.combatRecord?.captures ?? null;
  const story = card.openbfStory;
  const completedSet = new Set(story?.completed || []);
  const playedSet = new Set(story?.played || []);
  const hasStoryActivity = completedSet.size > 0 || playedSet.size > 0;
  const hasModes = card.modes.length > 0;
  const planetMaps = (card.mapBests || []).filter(entry => entry.mode !== 'campaign');
  const hasMaps = planetMaps.length > 0;
  if (captures == null && !hasStoryActivity && !hasModes && !hasMaps) return null;

  return <div className="profile-artifact" data-game="openbf">
    {story && (hasStoryActivity || showEmptyStory) && <div className="profile-artifact-block">
      <div className="profile-campaign-head">
        <span className="profile-artifact-label">501st Journal — Story Campaign</span>
        <span className="profile-campaign-meta">
          <strong>{completedSet.size} of {OPENBF_MISSIONS.length}</strong>
          {story.next && completedSet.size < OPENBF_MISSIONS.length && <Link className="profile-story-next" to="/arcade/openbf">
            Next: {story.next.place}
          </Link>}
        </span>
      </div>
      <div className="profile-mission-track profile-mission-track--story" aria-label="Battlefront story missions">
        {OPENBF_MISSIONS.map((mission, index) => {
          const done = completedSet.has(mission.id);
          const tried = !done && playedSet.has(mission.id);
          return <span
            key={mission.id}
            className="profile-mission-pip"
            data-completed={done ? 'true' : 'false'}
            data-tried={tried ? 'true' : undefined}
            title={`${mission.place} — ${mission.label}`}
          >
            <em>{index === 0 ? 'T' : index}</em>
            <span>{mission.place}</span>
          </span>;
        })}
      </div>
    </div>}

    {story && !hasStoryActivity && !showEmptyStory && <button
      type="button"
      className="profile-story-expand"
      onClick={() => setShowEmptyStory(true)}
    >
      <span>501st Story Campaign · 0 of {OPENBF_MISSIONS.length}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>}

    {captures != null && <div className="profile-chip-row">
      <span className="profile-pill-stat">
        <span>Best captures</span>
        <strong>{captures.toLocaleString('en-US')}</strong>
      </span>
    </div>}

    {hasModes && <div className="profile-artifact-block">
      <span className="profile-artifact-label">Modes</span>
      <div className="profile-chip-row">
        {card.modes.map((mode, index) => {
          const label = mode.mode_label || mode.label || mode.mode || `Mode ${index + 1}`;
          const matches = mode.matches != null ? `${mode.matches}` : null;
          return <span key={mode.mode || label} className="profile-pill-stat">
            <span>{label}</span>
            {matches && <strong>{matches}</strong>}
          </span>;
        })}
      </div>
    </div>}

    <MapBestsList maps={planetMaps} label="Planet bests" />
  </div>;
}

function GameShowcase({card}) {
  if (card.id === 'bo1') return <Bo1Showcase card={card} />;
  if (card.id === 'bo1-zm') return <ZombiesShowcase card={card} />;
  if (card.id === 'mw2') return <Mw3Showcase card={card} />;
  if (card.id === 'rstris') return <TetrisShowcase card={card} />;
  if (card.id === 'halo-ce') return <HaloShowcase card={card} />;
  if (card.id === 'openbf') return <BattlefrontShowcase card={card} />;
  return null;
}

function TetrisTotalsGrid({totals}) {
  if (!totals) return null;
  const items = [
    ['Runs', totals.runs],
    ['Lines', totals.lines],
    ['4-Line clears', totals.four_line_clears],
    ['Max combo', totals.max_combo],
  ].filter(([, value]) => value != null && value > 0);
  if (items.length === 0) return null;
  // Uses <div> cells (not <dl>/<dt>) so ArcadeProfile.test.jsx stats() reads Tetris podiums cleanly.
  return <div className="profile-tetris-totals" aria-label="Tetris career totals">
    {items.map(([label, value]) => <div key={label} className="profile-tetris-total">
      <span>{label}</span>
      <strong>{value.toLocaleString('en-US')}</strong>
    </div>)}
  </div>;
}

function shelfSubtitle(card) {
  if (card.rank) return card.rank.prestige > 0 ? `P${card.rank.prestige} · Lv ${card.rank.level}` : `Level ${card.rank.level}`;
  if (card.matches > 0) return `${card.matches} ${card.matches === 1 ? 'match' : 'matches'}`;
  if (card.playtime) return card.playtime;
  return 'Played';
}

function GameSpreadLog({card, gameLines, now}) {
  if (!gameLines || gameLines.length === 0) return null;
  const short = GAME_META[card.id]?.short || card.name;
  return <div className="profile-spread-log">
    <div className="profile-spread-log-head">
      <span className="profile-artifact-label">Recent {short} log</span>
      <span className="profile-spread-log-count">{gameLines.length} {gameLines.length === 1 ? 'entry' : 'entries'}</span>
    </div>
    <ol className="profile-spread-log-list">
      {gameLines.map(line => <li key={line.id}>
        <strong data-result={line.result || undefined}>{line.outcome}</strong>
        <span className="profile-spread-log-where">{line.where}</span>
        {line.facts.length > 0 && <span className="profile-spread-log-facts">{line.facts.slice(0, 3).join(' · ')}</span>}
        <time dateTime={line.iso || undefined}>{ago(line.at, now)}</time>
      </li>)}
    </ol>
  </div>;
}

export const GameDossiers = memo(function GameDossiers({played, spotlight, covers, unplayed, lines = [], isMe = true, now}) {
  const ordered = useMemo(
    () => (spotlight
      ? [spotlight, ...(played || []).filter(card => card.id !== spotlight.id)]
      : (played || [])),
    [played, spotlight],
  );
  const defaultId = ordered[0]?.id || '';
  const deckKey = ordered.map(c => c.id).join('|');
  const [selection, setSelection] = useState({deckKey, id: defaultId});
  const tabRefs = useRef({});
  const effectiveNow = useMemo(() => now ?? Date.now(), [now]);

  const selectedId = selection.deckKey === deckKey && ordered.some(c => c.id === selection.id)
    ? selection.id
    : defaultId;

  const linesByGame = useMemo(() => {
    const grouped = new Map();
    for (const line of lines || []) {
      const id = line.titleId || line.gameId;
      if (!id) continue;
      const bucket = grouped.get(id);
      if (!bucket) grouped.set(id, [line]);
      else if (bucket.length < 4) bucket.push(line);
    }
    return grouped;
  }, [lines]);

  if (ordered.length === 0) return null;

  const active = ordered.find(card => card.id === selectedId) || ordered[0];
  const activeCover = covers?.(active.art === 'rstris' ? 'sprint' : active.art);
  const activeGameLines = linesByGame.get(active.id) || [];

  function selectByIndex(nextIdx) {
    const next = ordered[(nextIdx + ordered.length) % ordered.length];
    if (!next) return;
    setSelection({deckKey, id: next.id});
    tabRefs.current[next.id]?.focus();
  }

  function handleTabKeyDown(event, index) {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      selectByIndex(index + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      selectByIndex(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectByIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectByIndex(ordered.length - 1);
    }
  }

  return <section className="profile-rack-section" aria-labelledby="profile-games">
    <div className="profile-section-head">
      <h2 id="profile-games">{ordered.length === 1 ? 'Played game' : 'Game cartridges'}</h2>
    </div>

    {ordered.length > 1 && <div
      className="profile-cartridge-rack"
      data-count={ordered.length}
      role="tablist"
      aria-label="Played games"
    >
      {ordered.map((card, index) => {
        const isSelected = card.id === active.id;
        const thumb = covers?.(card.art === 'rstris' ? 'sprint' : card.art);
        return <button
          key={card.id}
          ref={el => {tabRefs.current[card.id] = el;}}
          id={`cart-tab-${card.id}`}
          type="button"
          role="tab"
          tabIndex={isSelected ? 0 : -1}
          aria-selected={isSelected}
          aria-controls={`cart-panel-${card.id}`}
          className="profile-cart-tab"
          data-game={card.id}
          onClick={() => setSelection({deckKey, id: card.id})}
          onKeyDown={event => handleTabKeyDown(event, index)}
        >
          <span className="profile-cart-grip" aria-hidden="true" />
          <div className="profile-cart-art">
            <GameCover game={{id: card.art, thumb_url: thumb}} />
            <span className="profile-cart-logo" aria-hidden="true"><GameLogo game={card.id} size={22} /></span>
            {card.headline && <span className="profile-cart-badge">{card.headline.value}</span>}
          </div>
          <span className="profile-cart-label">
            <strong>{card.name}</strong>
            <span>{shelfSubtitle(card)}</span>
          </span>
        </button>;
      })}
    </div>}

    <article
      id={`cart-panel-${active.id}`}
      className="profile-spread"
      data-game={active.id}
      role="tabpanel"
      aria-labelledby={ordered.length > 1 ? `cart-tab-${active.id}` : undefined}
      aria-label={active.name}
    >
      <div className="profile-spread-left">
        <div className="profile-spread-cover-row">
          <GameCover game={{id: active.art, thumb_url: activeCover}} priority />
          <div className="profile-spread-title">
            <div className="profile-spread-title-row">
              <GameLogo game={active.id} size={26} />
              <h3><Link to={active.to}>{active.name}</Link></h3>
            </div>
            {active.headline && <div className="profile-spread-flex">
              <span>{active.headline.label}</span>
              <strong>{active.headline.shortValue || active.headline.value}</strong>
            </div>}
            <Link className="profile-play-btn" to={active.to} aria-label={`Play ${active.name}`}>
              <Play size={14} aria-hidden="true" />
              <span>Play now</span>
            </Link>
          </div>
        </div>

        {active.rank && <RankBar rank={active.rank} />}

        {active.stats.length > 0 && active.id !== 'rstris' && <dl className="profile-open-stats">
          {active.stats.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>}

        {active.id === 'rstris' && <TetrisTotalsGrid totals={active.tetrisTotals} />}
      </div>

      <div className="profile-spread-right">
        <GameShowcase card={active} />
        <GameSpreadLog card={active} gameLines={activeGameLines} now={effectiveNow} />
      </div>
    </article>

    {isMe && unplayed?.length > 0 && <UnplayedTray unplayed={unplayed} />}
  </section>;
});

export default GameDossiers;
