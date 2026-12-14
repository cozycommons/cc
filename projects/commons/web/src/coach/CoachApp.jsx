import React, { Suspense, useEffect, useRef, useState } from 'react';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import {
  BookOpen,
  Compass,
  Dumbbell,
  Film,
  Flame,
  Pin,
  PinOff,
  Play,
  Plus,
  Sparkles,
  StickyNote,
  TrendingUp,
  Upload,
} from 'lucide-react';
import { useSupabase } from '../contexts/SupabaseContext';
import { lazyWithRecovery } from '../lazyWithRecovery.js';
import {
  addPracticeRun,
  analyzeCoachMatch,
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
import CoachMascot from './CoachMascot.jsx';
import './coach.css';

const CoachViewer3D = lazyWithRecovery(() => import('./CoachViewer3D.jsx'));

const TAB_ORDER = ['queue', 'matches', 'reels', 'trends', 'maps', 'playbooks', 'practice'];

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
  const [analyzingAll, setAnalyzingAll] = useState(false);

  // Touch swipe between tabs on mobile
  const swipeStartRef = useRef(null);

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
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      let okCount = 0;
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        setNotice(`Uploading & analyzing ${i + 1}/${files.length}: ${file.name}…`);
        const done = await uploadParsedReplayFile(token, file, { gameId });
        try {
          await analyzeCoachMatch(token, done.match_id, gameId);
        } catch {
          // Analysis can be retried from the match viewer if needed
        }
        okCount += 1;
      }
      setNotice(
        okCount === 1
          ? 'Uploaded & analyzed 1 replay — ready to study in 3D.'
          : `Uploaded & analyzed ${okCount} replays — Reels, Trends & 3D Study are ready.`,
      );
      await refreshAll(gameId);
    } catch (err) {
      setError(err.message || 'Replay upload failed');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  }

  async function handleAnalyzeQueued() {
    const queued = matches.filter((m) => m.has_replay && m.analysis_status !== 'ready');
    if (!queued.length) return;
    setAnalyzingAll(true);
    setError('');
    setNotice('');
    try {
      for (let i = 0; i < queued.length; i += 1) {
        setNotice(`Analyzing ${i + 1}/${queued.length} (${queued[i].map_id || queued[i].match_id.slice(0, 8)})…`);
        await analyzeCoachMatch(token, queued[i].match_id, gameId);
      }
      setNotice(`Analyzed ${queued.length} match${queued.length === 1 ? '' : 'es'} — Reels, Trends & 3D Study are ready.`);
      await refreshAll(gameId);
    } catch (err) {
      setError(err.message || 'Analysis failed');
    } finally {
      setAnalyzingAll(false);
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

  function handleTouchStart(e) {
    if (e.touches.length !== 1) return;
    if (e.target.closest('.coach-clip-carousel, .coach-trends-table-wrap, .coach-tabs, input, textarea, select')) {
      swipeStartRef.current = null;
      return;
    }
    swipeStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }

  function handleTouchEnd(e) {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) < 68 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    const idx = TAB_ORDER.indexOf(tab);
    if (dx < 0 && idx < TAB_ORDER.length - 1) setTab(TAB_ORDER[idx + 1]);
    if (dx > 0 && idx > 0) setTab(TAB_ORDER[idx - 1]);
  }

  if (viewerTarget) {
    return (
      <div className="coach-shell">
        <Suspense fallback={<div className="coach-card">Loading 3D engine…</div>}>
          <CoachViewer3D
            token={token}
            maps={maps}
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

  const tabsConfig = [
    { id: 'queue', label: 'Before Queue', icon: Flame },
    { id: 'matches', label: 'Matches', count: matches.length, icon: Play },
    { id: 'reels', label: 'Reels', count: insights?.reels?.length || 0, icon: Film },
    { id: 'trends', label: 'Trends', icon: TrendingUp },
    { id: 'maps', label: '3D Maps', count: maps.length, icon: Compass },
    { id: 'playbooks', label: 'Playbooks', icon: BookOpen },
    { id: 'practice', label: 'Practice', count: practiceRuns.length, icon: Dumbbell },
  ];

  return (
    <main className="coach-shell" onTouchStart={handleTouchStart} onTouchEnd={handleTouchEnd}>
      <div className="coach-container">
        <header className="coach-header">
          <div className="coach-brand">
            <Link to="/" className="coach-brand-icon-wrap" aria-label="Back to Cozy Commons">
              <CoachMascot size={38} tone="light" animated className="coach-brand-icon" />
            </Link>
            <div>
              <h1 className="coach-title">Cozy Coach</h1>
              <p className="coach-subtitle">3D replay study, flash physics &amp; personal playbooks</p>
            </div>
          </div>
          <div className="coach-header-controls">
            <select aria-label="Game" value={gameId} onChange={(e) => setGameId(e.target.value)}>
              <option value="valorant">VALORANT</option>
              <option value="cs2">CS2</option>
            </select>
            <label className="coach-btn coach-btn-accent coach-upload-pill">
              <Upload size={15} />
              <span>{uploading ? 'Syncing…' : 'Upload Demo'}</span>
              <input type="file" multiple accept=".gz,.json.gz" disabled={uploading} onChange={handleFileUpload} />
            </label>
            <Link to="/coach/cue" className="coach-btn">
              <StickyNote size={15} />
              <span>Sticky Note</span>
            </Link>
          </div>
        </header>

        <section className="coach-cue-strip">
          <span className="coach-cue-label">
            <Sparkles size={13} />
            Active Cues
          </span>
          <div className="coach-cue-chips">
            {cues.map((c, idx) => (
              <span key={`${c.text}-${idx}`} className="coach-chip">
                {c.text}
              </span>
            ))}
            {!cues.length && <span className="coach-muted">Add a pre-game focus cue</span>}
          </div>
          <form onSubmit={handleAddCue} className="coach-cue-form">
            <input
              type="text"
              value={cueInput}
              onChange={(e) => setCueInput(e.target.value)}
              placeholder="Quick cue…"
              maxLength={100}
            />
            <button type="submit" className="coach-btn" aria-label="Add cue" disabled={!cueInput.trim()}>
              <Plus size={15} />
            </button>
          </form>
        </section>

        <nav className="coach-tabs" aria-label="Coach sections">
          {tabsConfig.map(({ id, label, count, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={tab === id ? 'coach-tab is-active' : 'coach-tab'}
              onClick={() => setTab(id)}
            >
              <Icon size={15} />
              <span>{label}</span>
              {typeof count === 'number' && <span className="coach-tab-badge">{count}</span>}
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
                  <h2>
                    <Flame size={18} />
                    Before-Queue Focus
                  </h2>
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
                      <Film size={15} />
                      Watch Learning Reels
                    </button>
                    <button type="button" className="coach-btn coach-btn-gold" onClick={() => setTab('maps')}>
                      <Compass size={15} />
                      Open 3D Flash Lab
                    </button>
                    <Link to="/coach/cue" className="coach-btn">
                      <StickyNote size={15} />
                      Pop Out Sticky Note
                    </Link>
                  </div>
                </section>
              </div>
            )}

            {tab === 'reels' && (
              <section className="coach-card">
                <h2>
                  <Film size={18} />
                  Learning Reels (Playable VODs)
                </h2>
                {!(insights?.reels?.length) ? (
                  <p className="coach-muted">Upload and analyze a replay to build swipeable cross-match habit playlists.</p>
                ) : (
                  <div className="coach-stack">
                    {insights.reels.map((reel) => (
                      <article key={reel.tag} className="coach-reel-card">
                        <div className="coach-study-sidebar-head">
                          <h3>
                            {reel.title} ({reel.count})
                          </h3>
                          <span className="coach-meta">{reel.description}</span>
                        </div>
                        <div className="coach-clip-carousel" style={{ marginTop: 10 }}>
                          {reel.clips.slice(0, 12).map((clip) => (
                            <button
                              key={`${clip.match_id}-${clip.fight_id}`}
                              type="button"
                              className="coach-clip-item"
                              onClick={() => openReelClip(clip)}
                            >
                              <div>
                                <span className="coach-map-pill" style={{ marginRight: 6 }}>
                                  {clip.map_id || 'Map'}
                                </span>
                                <strong>R{clip.round_num + 1}</strong> · {clip.category}
                              </div>
                              <div className="coach-meta" style={{ marginTop: 4 }}>
                                vs {clip.metrics_json?.opponent_agent || clip.metrics_json?.opponent_name || 'Enemy'} ·{' '}
                                {clip.metrics_json?.weapon || 'Rifle'} · {clip.metrics_json?.first_shot_speed_ms ?? 0} m/s
                              </div>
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
                <h2>
                  <TrendingUp size={18} />
                  Solo Trends (Last {insights?.trends?.length || 0} Analyzed Matches)
                </h2>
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
                            <td>
                              <span className="coach-map-pill">{t.map_id || '—'}</span>
                            </td>
                            <td>{t.agent || '—'}</td>
                            <td>
                              {t.kills} / {t.deaths}
                            </td>
                            <td>{t.headshot_pct}%</td>
                            <td>{t.moving_shot_pct}%</td>
                            <td>
                              {t.flashes_thrown} ({t.enemies_blinded})
                            </td>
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
                  <div className="coach-study-sidebar-head" style={{ marginBottom: 10 }}>
                    <h2 style={{ margin: 0 }}>
                      <Play size={18} />
                      Recent Matches &amp; Replays
                    </h2>
                    {matches.some((m) => m.has_replay && m.analysis_status !== 'ready') && (
                      <button
                        type="button"
                        className="coach-btn coach-btn-accent"
                        disabled={analyzingAll}
                        onClick={handleAnalyzeQueued}
                      >
                        <Sparkles size={14} />
                        {analyzingAll ? 'Analyzing…' : 'Analyze All'}
                      </button>
                    )}
                  </div>
                  {!matches.length ? (
                    <p className="coach-muted">No replays uploaded yet. Drop one or more parsed demos to start studying in 3D.</p>
                  ) : (
                    <ul className="coach-list">
                      {matches.map((m) => (
                        <li key={m.match_id} className="coach-list-row">
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span className="coach-map-pill">{m.map_id || 'Map'}</span>
                              <strong>{m.agent || 'Agent'}</strong>
                              <span className="coach-muted">{m.mode || 'Match'}</span>
                            </div>
                            <div className="coach-meta" style={{ marginTop: 4 }}>
                              {m.has_replay ? (m.replay_pinned ? 'Pinned VOD' : 'Ephemeral VOD') : 'Summary only'} ·{' '}
                              {m.analysis_status}
                            </div>
                          </div>
                          <div className="coach-row-actions">
                            {m.has_replay && (
                              <>
                                <button type="button" className="coach-btn" onClick={() => handleTogglePin(m)}>
                                  {m.replay_pinned ? <PinOff size={14} /> : <Pin size={14} />}
                                  {m.replay_pinned ? 'Unpin' : 'Pin'}
                                </button>
                                <button
                                  type="button"
                                  className="coach-btn coach-btn-gold"
                                  onClick={() => openMatchIn3D(m)}
                                >
                                  <Play size={14} />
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
                  <h2>
                    <Upload size={18} />
                    Sync Local Demos
                  </h2>
                  <p className="coach-muted">
                    Select one or multiple parsed replays at once. Latest 15 unpinned + 5 pinned VODs stay playable in 3D;
                    summaries &amp; trends persist permanently.
                  </p>
                  <label className="coach-upload-box">
                    <Upload size={22} />
                    <span>{uploading ? 'Uploading & analyzing…' : 'Drop or pick .json.gz replays'}</span>
                    <input type="file" multiple accept=".gz,.json.gz" disabled={uploading} onChange={handleFileUpload} />
                  </label>
                  <details className="coach-details">
                    <summary>Local CLI Sync (no stored credentials)</summary>
                    <pre className="coach-code">
{`python projects/coach-client/client.py list
python projects/coach-client/client.py parse --demo <file.vrf>
# Mint a short-lived upload URL via Cozy Commons MCP:
# coach_begin_replay_upload -> client.py upload -> coach_finalize_replay`}
                    </pre>
                  </details>
                </section>
              </div>
            )}

            {tab === 'maps' && (
              <section className="coach-card">
                <h2>
                  <Compass size={18} />
                  Installed 3D Maps &amp; Flash Lab
                </h2>
                {!maps.length ? (
                  <p className="coach-muted">
                    No 3D map packs activated yet. An admin can activate them via <code>coach_publish_map_github</code>.
                  </p>
                ) : (
                  <div className="coach-map-grid">
                    {maps.map((m) => (
                      <article key={`${m.game_id}-${m.map_id}`} className="coach-map-tile">
                        <h3>{m.display_name}</h3>
                        <p className="coach-muted" style={{ margin: 0 }}>
                          {(m.archive_size / (1024 * 1024)).toFixed(1)} MiB · {m.files?.length || 0} 3D assets
                        </p>
                        <button
                          type="button"
                          className="coach-btn coach-btn-accent"
                          onClick={() => setViewerTarget({ mapMeta: m, matchId: null })}
                        >
                          <Sparkles size={15} />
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
                <h2>
                  <BookOpen size={18} />
                  Map Playbook
                </h2>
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
                <h2>
                  <Dumbbell size={18} />
                  Practice Log
                </h2>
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
      </div>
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
    return (
      <main className="coach-shell">
        <div className="coach-container">
          <div className="coach-card">Checking session…</div>
        </div>
      </main>
    );
  }

  if (!session?.access_token) {
    const signInHref = `/account?next=${encodeURIComponent(location.pathname + location.search)}`;
    return (
      <main className="coach-shell">
        <div className="coach-card coach-signin-card">
          <div className="coach-brand-icon-wrap" style={{ width: 68, height: 68 }}>
            <CoachMascot size={50} tone="light" animated className="coach-brand-icon" />
          </div>
          <h1 className="coach-title">Cozy Coach</h1>
          <p className="coach-muted" style={{ margin: 0 }}>
            Sign in to access your 3D replays, private map Flash Lab, and personal playbooks.
          </p>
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
