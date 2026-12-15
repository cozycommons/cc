import React from 'react';
import { formatMapTitle, getMapVisual } from './coachMaps.js';

export const TAPE_SOURCE_URL = 'https://github.com/cozycommons/cc/tree/main/projects/commons/web/src/coach';
export const TAPE_ROADMAP_URL = 'https://github.com/cozycommons/cc/blob/main/docs/tape-architecture.md';

const MODE_GLYPHS = {
  match: (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <rect x="2.5" y="4" width="15" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8.5 7.5v5l4-2.5z" fill="currentColor" />
    </svg>
  ),
  study: (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle cx="10" cy="10" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10 2.5v4M10 13.5v4M2.5 10h4M13.5 10h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  ),
  sandbox: (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path d="M3 14.5 10 4l7 10.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx="10" cy="11.5" r="1.6" fill="currentColor" />
    </svg>
  ),
};

export function TapeReelMark({ size = 40 }) {
  return (
    <svg className="tape-reel-mark" viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" focusable="false">
      <circle cx="20" cy="20" r="17" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="20" cy="20" r="3" fill="currentColor" />
      {[0, 72, 144, 216, 288].map((deg) => (
        <circle
          key={deg}
          cx={20 + 9 * Math.cos((deg * Math.PI) / 180)}
          cy={20 + 9 * Math.sin((deg * Math.PI) / 180)}
          r="3.4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
        />
      ))}
    </svg>
  );
}

export function pickLeadRecording(matches, focus) {
  const footage = matches.filter((m) => m.has_replay);
  if (!footage.length) return null;
  if (focus && footage.some((m) => m.match_id === focus.match_id)) return focus;
  return footage.find((m) => m.analysis_status === 'ready') || footage[0];
}

function ModeButton({ kind, label, hint, onClick, onHover, disabled }) {
  return (
    <button
      type="button"
      className={`tape-mode tape-mode-${kind}`}
      onClick={onClick}
      onMouseEnter={onHover}
      disabled={disabled}
    >
      <span className="tape-mode-glyph">{MODE_GLYPHS[kind]}</span>
      <span className="tape-mode-text">
        <strong>{label}</strong>
        <small>{hint}</small>
      </span>
    </button>
  );
}

function LeadArt({ mapId }) {
  const vis = getMapVisual(mapId);
  const src = vis?.splash || vis?.banner || vis?.minimap;
  return (
    <div className="tape-lead-art">
      {src ? <img src={src} alt="" loading="lazy" /> : <TapeReelMark size={44} />}
    </div>
  );
}

export function TapeFilmRoom({
  matches,
  maps,
  gameId,
  isSourceGame,
  focus,
  loading,
  watchLine,
  hasMapsTab,
  onMatchView,
  onStudy,
  onSandbox,
  onWarm,
  onShowMaps,
  onRetry,
}) {
  if (loading && !matches.length) return null;
  const lead = pickLeadRecording(matches, focus);

  if (lead) {
    const mapMeta = maps.find((m) => m.map_id === (lead.map_id || '').toLowerCase()) || null;
    const playable = Boolean(mapMeta) || isSourceGame;
    const ready = lead.analysis_status === 'ready';
    const sandboxReady = Boolean(mapMeta) && !isSourceGame;
    return (
      <section className="tape-lead" aria-label="Up next in your film room">
        <LeadArt mapId={lead.map_id} />
        <div className="tape-lead-copy">
          <span className="tape-eyebrow">Up next</span>
          <h2 className="tape-lead-title">
            {formatMapTitle(lead.map_id)}
            {lead.agent ? <span> · {lead.agent}</span> : null}
          </h2>
          {playable ? (
            <p className="tape-lead-watch">
              <span className="tape-watch-label">Watch for</span>
              {ready ? watchLine(lead) : 'Match view is ready. Study opens after analysis.'}
            </p>
          ) : (
            <p className="tape-lead-watch is-blocked" role="status">
              The {formatMapTitle(lead.map_id)} 3D map isn&apos;t installed on this server, so this recording can&apos;t open yet.
            </p>
          )}
        </div>
        <div className="tape-lead-actions">
          {playable ? (
            <>
              <ModeButton
                kind="match"
                label="Match view"
                hint="Watch the full round"
                onHover={() => onWarm(lead, mapMeta)}
                onClick={() => onMatchView(lead)}
              />
              {!isSourceGame && (
                <ModeButton
                  kind="study"
                  label="Study"
                  hint={ready ? 'Your duels, one at a time' : 'Needs analysis first'}
                  disabled={!ready}
                  onHover={() => onWarm(lead, mapMeta)}
                  onClick={() => onStudy(lead)}
                />
              )}
              {sandboxReady && (
                <ModeButton
                  kind="sandbox"
                  label="Sandbox"
                  hint="Empty map, try your own utility"
                  onClick={() => onSandbox(mapMeta)}
                />
              )}
            </>
          ) : (
            <>
              {hasMapsTab && maps.length > 0 && (
                <button type="button" className="coach-btn coach-btn-sm" onClick={onShowMaps}>
                  See installed maps
                </button>
              )}
              <button type="button" className="coach-btn coach-btn-sm" onClick={onRetry}>
                Check again
              </button>
            </>
          )}
        </div>
      </section>
    );
  }

  if (isSourceGame) return null;

  const firstMap = maps[0];
  if (firstMap) {
    return (
      <section className="tape-lead" aria-label="Start in the sandbox">
        <LeadArt mapId={firstMap.map_id} />
        <div className="tape-lead-copy">
          <span className="tape-eyebrow">No recordings yet</span>
          <h2 className="tape-lead-title">{firstMap.display_name || formatMapTitle(firstMap.map_id)}</h2>
          <p className="tape-lead-watch">
            <span className="tape-watch-label">Watch for</span>
            Which angles a flash actually blinds. Throw one, then check every hold it reaches.
          </p>
        </div>
        <div className="tape-lead-actions">
          <ModeButton
            kind="sandbox"
            label="Sandbox"
            hint="Empty map, try your own utility"
            onClick={() => onSandbox(firstMap)}
          />
          {hasMapsTab && maps.length > 1 && (
            <button type="button" className="coach-btn coach-btn-sm" onClick={onShowMaps}>
              All {maps.length} maps
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="tape-lead is-empty" aria-label="Nothing to watch yet">
      <LeadArt mapId={null} />
      <div className="tape-lead-copy">
        <span className="tape-eyebrow">Nothing to watch yet</span>
        <p className="tape-lead-watch is-blocked" role="status">
          No recordings and no 3D maps are installed for {gameId.toUpperCase()} on this server.
        </p>
      </div>
      <div className="tape-lead-actions">
        <button type="button" className="coach-btn coach-btn-sm" onClick={onRetry}>
          Check again
        </button>
      </div>
    </section>
  );
}

export function TapeSourceLinks() {
  return (
    <footer className="tape-source-links">
      <span>Tape is built in public.</span>
      <a href={TAPE_SOURCE_URL} target="_blank" rel="noreferrer">
        Source
      </a>
      <a href={TAPE_ROADMAP_URL} target="_blank" rel="noreferrer">
        How it works &amp; what&apos;s next
      </a>
    </footer>
  );
}
