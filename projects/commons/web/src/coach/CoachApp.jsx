import React, { Suspense, useEffect, useState } from 'react';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import { useSupabase } from '../contexts/SupabaseContext';
import { lazyWithRecovery } from '../lazyWithRecovery.js';
import {
  addPracticeRun,
  getCoachInsights,
  getCues,
  listCoachMaps,
  listCoachMatches,
  listPlaybooks,
  listPracticeRuns,
  pinCoachReplay,
  saveCues,
  savePlaybook,
  uploadParsedReplayFile,
} from './coachApi';
import CoachCueOverlay from './CoachCueOverlay.jsx';
import './coach.css';

const CoachViewer3D = lazyWithRecovery(() => import('./CoachViewer3D.jsx'));

function CoachWorkspace({ token }) {
  const [gameId, setGameId] = useState('valorant');
  const [tab, setTab] = useState('matches');
  const [maps, setMaps] = useState([]);
  const [matches, setMatches] = useState([]);
  const [playbooks, setPlaybooks] = useState([]);
  const [practiceRuns, setPracticeRuns] = useState([]);
  const [cues, setCues] = useState([]);
  const [insights, setInsights] = useState(null);
  const [cueInput, setCueInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Active 3D study session (map + optional matchId)
  const [viewerTarget, setViewerTarget] = useState(null);

  // Playbook editor state
  const [pbMapId, setPbMapId] = useState('bind');
  const [pbSide, setPbSide] = useState('attack');
  const [pbNotes, setPbNotes] = useState('');

  // Practice quick log
  const [drillType, setDrillType] = useState('guardian_dm');
  const [drillScore, setDrillScore] = useState('');
  const [uploading, setUploading] = useState(false);

  async function refreshAll(activeGame = gameId) {
    setLoading(true);
    setError('');
    try {
      const [mapsRes, matchesRes, pbRes, pracRes, cuesRes, insRes] = await Promise.all([
        listCoachMaps(token, activeGame),
        listCoachMatches(token, activeGame),
        listPlaybooks(token, activeGame),
        listPracticeRuns(token, activeGame),
        getCues(token, activeGame),
        getCoachInsights(token, activeGame).catch(() => null),
      ]);
      setMaps(mapsRes.maps || []);
      setMatches(matchesRes.matches || []);
      setPlaybooks(pbRes.playbooks || []);
      setPracticeRuns(pracRes.runs || []);
      setCues(cuesRes.active_cues_json || []);
      setInsights(insRes);
    } catch (err) {
      setError(err.message || 'Failed to load Cozy Coach data');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refreshAll(gameId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, gameId]);

  useEffect(() => {
    const existing = playbooks.find((p) => p.map_id === pbMapId && p.side === pbSide);
    setPbNotes(existing?.plan_json?.notes || '');
  }, [playbooks, pbMapId, pbSide]);

  async function handleFileUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const done = await uploadParsedReplayFile(token, file, { gameId });
      setNotice(`Uploaded ${done.match_id} (${(done.replay_bytes / (1024 * 1024)).toFixed(2)} MiB)`);
      await refreshAll(gameId);
    } catch (err) {
      setError(err.message || 'Replay upload failed');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  }

  async function handleTogglePin(match) {
    setError('');
    try {
      await pinCoachReplay(token, match.match_id, !match.replay_pinned, gameId);
      await refreshAll(gameId);
    } catch (err) {
      setError(err.message || 'Could not update pin');
    }
  }

  async function handleAddCue(e) {
    e.preventDefault();
    const text = cueInput.trim();
    if (!text) return;
    setCueInput('');
    try {
      const saved = await saveCues(token, { gameId, activeCues: [...cues, { text, done: false }] });
      setCues(saved.active_cues_json || []);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleSavePlaybook(e) {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      // Refetch latest playbook before saving so throws saved in the 3D viewer or another tab are never wiped.
      const latest = await listPlaybooks(token, gameId, pbMapId);
      const existing = (latest.playbooks || []).find((p) => p.map_id === pbMapId && p.side === pbSide);
      await savePlaybook(token, pbMapId, pbSide, {
        gameId,
        planJson: { ...existing?.plan_json, notes: pbNotes },
        savedThrowsJson: existing?.saved_throws_json || [],
      });
      setNotice(`Saved ${pbMapId} (${pbSide}) playbook`);
      await refreshAll(gameId);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleLogPractice(e) {
    e.preventDefault();
    if (!drillType.trim()) return;
    setError('');
    try {
      await addPracticeRun(token, {
        gameId,
        source: 'coach_native',
        drillType: drillType.trim(),
        scoreJson: drillScore.trim() ? { note: drillScore.trim() } : {},
      });
      setDrillScore('');
      await refreshAll(gameId);
    } catch (err) {
      setError(err.message);
    }
  }

  function openMatchIn3D(match, initialClip = null) {
    const mapKey = (match.map_id || '').toLowerCase();
    const mapMeta = maps.find((m) => m.map_id === mapKey);
    if (!mapMeta) {
      setError(`3D map package for "${match.map_id || 'this match'}" is not installed yet.`);
      return;
    }
    setViewerTarget({ mapMeta, matchId: match.has_replay ? match.match_id : null, initialClip });
  }

  function openReelClip(clip) {
    const mapKey = (clip.map_id || '').toLowerCase();
    const mapMeta = maps.find((m) => m.map_id === mapKey);
    if (!mapMeta) {
      setError(`3D map package for "${clip.map_id || 'this clip'}" is not installed yet.`);
      return;
    }
    setViewerTarget({ mapMeta, matchId: clip.match_id, initialClip: clip });
  }

  if (viewerTarget) {
    return (
      <div className="coach-shell">
        <Suspense fallback={<div className="coach-card">Loading 3D engine…</div>}>
          <CoachViewer3D
            token={token}
            mapMeta={viewerTarget.mapMeta}
            matchId={viewerTarget.matchId}
            initialClip={viewerTarget.initialClip || null}
            gameId={gameId}
            onBack={() => {
              setViewerTarget(null);
              refreshAll(gameId);
            }}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <main className="coach-shell">
      <header className="coach-header">
        <div>
          <h1 className="coach-title">Cozy Coach</h1>
          <p className="coach-subtitle">3D replay study, flash physics &amp; personal playbooks</p>
        </div>
        <div className="coach-header-controls">
          <select aria-label="Game" value={gameId} onChange={(e) => setGameId(e.target.value)}>
            <option value="valorant">VALORANT</option>
            <option value="cs2">CS2</option>
          </select>
          <Link to="/coach/cue" className="coach-btn">
            Sticky Note
          </Link>
        </div>
      </header>

      <section className="coach-cue-strip">
        <span className="coach-cue-label">Active Cues</span>
        <div className="coach-cue-chips">
          {cues.map((c, idx) => (
            <span key={`${c.text}-${idx}`} className="coach-chip">
              {c.text}
            </span>
          ))}
          {!cues.length && <span className="coach-muted">None set</span>}
        </div>
        <form onSubmit={handleAddCue} className="coach-inline-form">
          <input
            type="text"
            value={cueInput}
            onChange={(e) => setCueInput(e.target.value)}
            placeholder="Quick cue…"
            maxLength={100}
          />
          <button type="submit" className="coach-btn" disabled={!cueInput.trim()}>
            +
          </button>
        </form>
      </section>

      <nav className="coach-tabs" aria-label="Coach sections">
        {[
          ['queue', 'Before Queue'],
          ['matches', `Matches (${matches.length})`],
          ['reels', `Reels (${insights?.reels?.length || 0})`],
          ['trends', 'Trends'],
          ['maps', `3D Maps (${maps.length})`],
          ['playbooks', 'Playbooks'],
          ['practice', `Practice (${practiceRuns.length})`],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={tab === id ? 'coach-tab is-active' : 'coach-tab'}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      {error && <div className="coach-alert coach-alert-error">{error}</div>}
      {notice && <div className="coach-alert coach-alert-ok">{notice}</div>}

      {loading ? (
        <div className="coach-card">Loading…</div>
      ) : (
        <>
          {tab === 'queue' && (
            <div className="coach-grid">
              <section className="coach-card">
                <h2>Before-Queue Focus</h2>
                <div className="coach-kpi-row">
                  <div className="coach-kpi">
                    <span>Analyzed</span>
                    <strong>{insights?.before_queue?.analyzed_matches ?? 0}</strong>
                  </div>
                  <div className="coach-kpi">
                    <span>Playable VODs</span>
                    <strong>{insights?.before_queue?.playable_replays ?? 0}</strong>
                  </div>
                  <div className="coach-kpi">
                    <span>7d Practice</span>
                    <strong>{insights?.before_queue?.practice_runs_7d ?? 0}</strong>
                  </div>
                  <div className="coach-kpi">
                    <span>Recent Moving %</span>
                    <strong>{insights?.before_queue?.avg_moving_shot_pct ?? 0}%</strong>
                  </div>
                  <div className="coach-kpi">
                    <span>Recent HS %</span>
                    <strong>{insights?.before_queue?.avg_headshot_pct ?? 0}%</strong>
                  </div>
                </div>
                <ul className="coach-list">
                  {(insights?.before_queue?.focus_items || []).map((item) => (
                    <li key={item.id} className="coach-list-row">
                      <div>
                        <strong>{item.title}</strong>
                        <div className="coach-meta">{item.action}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
              <section className="coach-card">
                <h2>Quick Launch</h2>
                <p className="coach-muted">Jump straight into a reel, sticky cues, or 3D Flash Lab before queuing.</p>
                <div className="coach-stack">
                  <button type="button" className="coach-btn coach-btn-accent" onClick={() => setTab('reels')}>
                    Watch Learning Reels
                  </button>
                  <button type="button" className="coach-btn" onClick={() => setTab('maps')}>
                    Open 3D Flash Lab
                  </button>
                  <Link to="/coach/cue" className="coach-btn">
                    Pop Out Sticky Note (/coach/cue)
                  </Link>
                </div>
              </section>
            </div>
          )}

          {tab === 'reels' && (
            <section className="coach-card">
              <h2>Learning Reels (Playable VODs)</h2>
              {!(insights?.reels?.length) ? (
                <p className="coach-muted">Analyze an uploaded match first to build cross-match habit playlists.</p>
              ) : (
                <div className="coach-stack">
                  {insights.reels.map((reel) => (
                    <article key={reel.tag} className="coach-reel-card">
                      <div className="coach-study-sidebar-head">
                        <h3>{reel.title} ({reel.count})</h3>
                        <span className="coach-meta">{reel.description}</span>
                      </div>
                      <div className="coach-clip-list" style={{ marginTop: 8 }}>
                        {reel.clips.slice(0, 8).map((clip) => (
                          <button
                            key={`${clip.match_id}-${clip.fight_id}`}
                            type="button"
                            className="coach-clip-item"
                            onClick={() => openReelClip(clip)}
                          >
                            <strong>{clip.map_id || 'Map'} R{clip.round_num + 1}</strong> · {clip.category} vs{' '}
                            {clip.metrics_json?.opponent_agent || clip.metrics_json?.opponent_name}
                            <span className="coach-meta" style={{ marginLeft: 8 }}>
                              {clip.metrics_json?.weapon || ''} · {clip.metrics_json?.first_shot_speed_ms ?? 0} m/s
                            </span>
                          </button>
                        ))}
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}

          {tab === 'trends' && (
            <section className="coach-card">
              <h2>Solo Trends (Last {insights?.trends?.length || 0} Analyzed Matches)</h2>
              {!(insights?.trends?.length) ? (
                <p className="coach-muted">Analyze matches to track headshot %, moving-shot %, and flash impact over time.</p>
              ) : (
                <div className="coach-trends-table-wrap">
                  <table className="coach-trends-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Map</th>
                        <th>Agent</th>
                        <th>K / D</th>
                        <th>HS %</th>
                        <th>Moving %</th>
                        <th>Flashes (Blinded)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {insights.trends.map((t) => (
                        <tr key={t.match_id}>
                          <td>{(t.played_at || '').slice(0, 10) || '—'}</td>
                          <td>{t.map_id || '—'}</td>
                          <td>{t.agent || '—'}</td>
                          <td>{t.kills} / {t.deaths}</td>
                          <td>{t.headshot_pct}%</td>
                          <td>{t.moving_shot_pct}%</td>
                          <td>{t.flashes_thrown} ({t.enemies_blinded})</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {tab === 'matches' && (
            <div className="coach-grid">
              <section className="coach-card">
                <h2>Recent Matches &amp; Ephemeral Replays</h2>
                {!matches.length ? (
                  <p className="coach-muted">No matches uploaded yet. Sync a local demo on the right to start studying.</p>
                ) : (
                  <ul className="coach-list">
                    {matches.map((m) => (
                      <li key={m.match_id} className="coach-list-row">
                        <div>
                          <strong>{m.map_id || 'Unknown map'}</strong> · {m.agent || 'Agent'} ·{' '}
                          <span className="coach-muted">{m.mode || 'Match'}</span>
                          <div className="coach-meta">
                            <code>{m.match_id.slice(0, 12)}</code> ·{' '}
                            {m.has_replay ? (m.replay_pinned ? 'Pinned VOD' : 'Ephemeral VOD') : 'Summary only'} ·{' '}
                            {m.analysis_status}
                          </div>
                        </div>
                        <div className="coach-row-actions">
                          {m.has_replay && (
                            <>
                              <button type="button" className="coach-btn" onClick={() => handleTogglePin(m)}>
                                {m.replay_pinned ? 'Unpin' : 'Pin'}
                              </button>
                              <button
                                type="button"
                                className="coach-btn coach-btn-accent"
                                onClick={() => openMatchIn3D(m)}
                              >
                                Study 3D
                              </button>
                            </>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="coach-card">
                <h2>Sync Local Demo</h2>
                <p className="coach-muted">
                  Replays stay ephemeral (latest 15 unpinned + up to 5 pinned). Summaries &amp; trends stay permanently.
                </p>
                <label className="coach-upload-box">
                  <span>{uploading ? 'Uploading parsed replay…' : 'Upload parsed .json.gz replay'}</span>
                  <input type="file" accept=".gz,.json.gz" disabled={uploading} onChange={handleFileUpload} />
                </label>
                <details className="coach-details">
                  <summary>Credential-free CLI (`projects/coach-client`)</summary>
                  <pre className="coach-code">
{`python projects/coach-client/client.py list
python projects/coach-client/client.py parse --demo <file.vrf>
# Ask your agent on Cozy Commons MCP to mint a presigned URL:
# coach_begin_replay_upload -> client.py upload -> coach_finalize_replay`}
                  </pre>
                </details>
              </section>
            </div>
          )}

          {tab === 'maps' && (
            <section className="coach-card">
              <h2>Installed 3D Maps &amp; Flash Lab</h2>
              {!maps.length ? (
                <p className="coach-muted">
                  No 3D map packs activated yet. An admin can activate them via <code>coach_publish_map_github</code>.
                </p>
              ) : (
                <div className="coach-map-grid">
                  {maps.map((m) => (
                    <article key={`${m.game_id}-${m.map_id}`} className="coach-map-tile">
                      <h3>{m.display_name}</h3>
                      <p className="coach-muted">
                        {(m.archive_size / (1024 * 1024)).toFixed(1)} MiB · {m.files?.length || 0} assets
                      </p>
                      <button
                        type="button"
                        className="coach-btn coach-btn-accent"
                        onClick={() => setViewerTarget({ mapMeta: m, matchId: null })}
                      >
                        Open 3D Flash Lab
                      </button>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}

          {tab === 'playbooks' && (
            <section className="coach-card">
              <h2>Map Playbook</h2>
              <form onSubmit={handleSavePlaybook} className="coach-stack">
                <div className="coach-row-actions">
                  <select aria-label="Playbook map" value={pbMapId} onChange={(e) => setPbMapId(e.target.value)}>
                    {(maps.length ? maps.map((m) => m.map_id) : ['abyss', 'bind', 'lotus', 'summit']).map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                  <select aria-label="Playbook side" value={pbSide} onChange={(e) => setPbSide(e.target.value)}>
                    <option value="attack">Attack</option>
                    <option value="defense">Defense</option>
                  </select>
                </div>
                <textarea
                  rows={6}
                  value={pbNotes}
                  onChange={(e) => setPbNotes(e.target.value)}
                  placeholder="Default plan, opener flash timings, trade triggers…"
                />
                <div>
                  <button type="submit" className="coach-btn coach-btn-accent">
                    Save Playbook
                  </button>
                </div>
              </form>
              {(() => {
                const cur = playbooks.find((p) => p.map_id === pbMapId && p.side === pbSide);
                const saved = cur?.saved_throws_json || [];
                if (!saved.length) return null;
                return (
                  <div className="coach-grades-section" style={{ marginTop: 14 }}>
                    <h4>Saved Throws ({saved.length})</h4>
                    <ul className="coach-list">
                      {saved.map((th, idx) => (
                        <li key={idx} className="coach-list-row">
                          <div>
                            <strong>{th.label || `${th.kind} throw`}</strong>
                            {th.verdict && <div className="coach-meta">{th.verdict}</div>}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })()}
            </section>
          )}

          {tab === 'practice' && (
            <section className="coach-card">
              <h2>Practice Log</h2>
              <form onSubmit={handleLogPractice} className="coach-inline-form">
                <input
                  type="text"
                  value={drillType}
                  onChange={(e) => setDrillType(e.target.value)}
                  placeholder="Drill (e.g. guardian_dm)"
                />
                <input
                  type="text"
                  value={drillScore}
                  onChange={(e) => setDrillScore(e.target.value)}
                  placeholder="Result note (e.g. 42% HS, clean stops)"
                />
                <button type="submit" className="coach-btn coach-btn-accent">
                  Log Run
                </button>
              </form>
              <ul className="coach-list">
                {practiceRuns.map((run) => (
                  <li key={run.id} className="coach-list-row">
                    <div>
                      <strong>{run.drill_type}</strong> · <span className="coach-muted">{run.source}</span>
                      {run.score_json?.note && <div className="coach-meta">{run.score_json.note}</div>}
                    </div>
                    <span className="coach-muted">{(run.played_at || '').slice(0, 10)}</span>
                  </li>
                ))}
                {!practiceRuns.length && <li className="coach-muted">No practice runs logged yet.</li>}
              </ul>
            </section>
          )}
        </>
      )}
    </main>
  );
}

export default function CoachApp() {
  const { supabase } = useSupabase();
  const [session, setSession] = useState(undefined);
  const location = useLocation();

  useEffect(() => {
    if (!supabase) {
      setSession(null);
      return undefined;
    }
    let mounted = true;
    supabase.auth.getSession().then(({ data }) => {
      if (mounted) setSession(data?.session ?? null);
    });
    const { data } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (mounted) setSession(nextSession ?? null);
    });
    return () => {
      mounted = false;
      data?.subscription?.unsubscribe?.();
    };
  }, [supabase]);

  if (session === undefined) {
    return <main className="coach-shell"><div className="coach-card">Checking session…</div></main>;
  }

  if (!session?.access_token) {
    const signInHref = `/account?next=${encodeURIComponent(location.pathname + location.search)}`;
    return (
      <main className="coach-shell">
        <div className="coach-card">
          <h1>Cozy Coach</h1>
          <p className="coach-muted">Sign in to access your 3D replays, private map Flash Lab, and playbooks.</p>
          <Link to={signInHref} className="coach-btn coach-btn-accent">
            Sign in with Cozy Commons
          </Link>
        </div>
      </main>
    );
  }

  return (
    <Routes>
      <Route path="cue" element={<CoachCueOverlay token={session.access_token} />} />
      <Route path="*" element={<CoachWorkspace token={session.access_token} />} />
    </Routes>
  );
}
