import {memo, useState} from 'react';
import {ChevronDown, ChevronUp, Swords} from 'lucide-react';
import {GameLogo} from './GameLogo.jsx';

function barWidths(myVal, theirVal, lowerIsBetter) {
  const a = Number(myVal);
  const b = Number(theirVal);
  if (!Number.isFinite(a) || !Number.isFinite(b) || (a <= 0 && b <= 0)) return [50, 50];
  if (lowerIsBetter) {
    // Lower is better (e.g., Sprint time ms): faster time gets the fuller bar.
    const best = Math.min(a, b);
    return [
      Math.max(18, Math.round((best / a) * 100)),
      Math.max(18, Math.round((best / b) * 100)),
    ];
  }
  const peak = Math.max(a, b);
  return [
    Math.max(16, Math.round((a / peak) * 100)),
    Math.max(16, Math.round((b / peak) * 100)),
  ];
}

export const PeerComparison = memo(function PeerComparison({player}) {
  const [open, setOpen] = useState(true);
  const vs = player?.vs_me;
  if (!player || player.is_me !== false || !vs) return null;

  const h2h = vs.tetris_h2h || null;
  const metrics = Array.isArray(vs.metrics) ? vs.metrics : [];
  const summary = vs.summary || null;
  const hasH2h = Boolean(h2h && ((h2h.wins || 0) + (h2h.losses || 0) + (h2h.draws || 0) > 0));
  if (!hasH2h && metrics.length === 0) return null;

  const wins = h2h ? (h2h.my_wins ?? h2h.wins ?? 0) : 0;
  const losses = h2h ? (h2h.their_wins ?? h2h.losses ?? 0) : 0;
  const draws = h2h ? (h2h.draws ?? 0) : 0;
  const totalH2h = wins + losses + draws;

  return <section className="profile-compare" aria-labelledby="profile-compare-head">
    <div className="profile-compare-head">
      <div className="profile-compare-title">
        <Swords size={16} aria-hidden="true" />
        <h2 id="profile-compare-head">You vs {player.name}</h2>
        {summary && (summary.my_leads > 0 || summary.their_leads > 0 || summary.ties > 0) && <span className="profile-compare-tally">
          You lead {summary.my_leads} · {player.name} leads {summary.their_leads}{summary.ties > 0 ? ` · ${summary.ties} tied` : ''}
        </span>}
      </div>
      <button
        type="button"
        className="profile-compare-toggle"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        {open ? <><ChevronUp size={14} aria-hidden="true" />Hide</> : <><ChevronDown size={14} aria-hidden="true" />Compare</>}
      </button>
    </div>

    {open && <div className="profile-compare-body">
      {hasH2h && <div className="profile-duel-bar">
        <div className="profile-duel-labels">
          <span className="profile-duel-side" data-winner={wins > losses ? 'true' : undefined}>You · {wins}W</span>
          <span className="profile-duel-mid">Tetris Battle H2H{draws > 0 ? ` · ${draws}D` : ''}</span>
          <span className="profile-duel-side" data-winner={losses > wins ? 'true' : undefined}>{player.name} · {losses}W</span>
        </div>
        <div className="profile-duel-track" role="img" aria-label={`Tetris head-to-head: ${wins} wins, ${losses} losses`}>
          {wins > 0 && <span className="profile-duel-me" style={{width: `${(wins / totalH2h) * 100}%`}} />}
          {draws > 0 && <span className="profile-duel-draw" style={{width: `${(draws / totalH2h) * 100}%`}} />}
          {losses > 0 && <span className="profile-duel-them" style={{width: `${(losses / totalH2h) * 100}%`}} />}
        </div>
      </div>}

      {metrics.length > 0 && <div className="profile-compare-grid">
        {metrics.map(metric => {
          const [myPct, theirPct] = barWidths(metric.my_value, metric.their_value, metric.lower_is_better);
          return <div key={metric.id} className="profile-compare-row">
            <div className="profile-compare-meta">
              <GameLogo game={metric.game} size={18} />
              <span className="profile-compare-label">{metric.label}</span>
            </div>
            <div className="profile-compare-bars">
              <div className="profile-compare-side" data-side="me" data-leader={metric.leader === 'me' ? 'true' : undefined}>
                <span className="profile-compare-val">{metric.my_display}</span>
                <div className="profile-compare-meter"><span style={{width: `${myPct}%`}} /></div>
              </div>
              <div className="profile-compare-side" data-side="them" data-leader={metric.leader === 'them' ? 'true' : undefined}>
                <div className="profile-compare-meter"><span style={{width: `${theirPct}%`}} /></div>
                <span className="profile-compare-val">{metric.their_display}</span>
              </div>
            </div>
          </div>;
        })}
      </div>}
    </div>}
  </section>;
});

export default PeerComparison;
