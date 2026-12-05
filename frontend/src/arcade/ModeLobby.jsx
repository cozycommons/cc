import React from 'react';
import ModeArt from './ModeArt';

const MODES = {
  sprint: {title: 'Sprint', label: '01 / TIME ATTACK', description: 'Clear 40 lines. Chase your fastest finish.'},
  marathon: {title: 'Marathon', label: '02 / ENDURANCE', description: 'Build a high score as the pace climbs.'},
  battle: {title: 'Battle', label: '03 / VS CPU', description: 'Outlast the built-in opponent.'},
};
export const PREVIEW_GAMES = Object.entries(MODES).map(([id, {title}]) => ({id, title}));

export default function ModeLobby({games, selected, onSelect, children}) {
  return <section className="arcade-lobby" aria-label="Choose a mode">
    <div className="arcade-lobby-intro">
      <p className="arcade-kicker">COZY COMMONS / GAME ROOM</p>
      <h2>Pick your game.</h2>
      <p>Fast blocks, big stacks, one more round.</p>
    </div>
    <div className="arcade-mode-grid" aria-label="Games">
      {games.map(game => {
        const mode = MODES[game.id];
        const chosen = game.id === selected;
        return <button type="button" className="arcade-mode-card" data-mode={game.id} key={game.id}
          aria-label={game.title} aria-pressed={chosen} onClick={() => onSelect(game.id)}>
          <span className="arcade-illustration"><ModeArt mode={game.id}/></span>
          <span className="arcade-card-body">
            <span className="arcade-card-top">
              <span className="arcade-card-kicker">{mode?.label || 'ARCADE'}</span>
              {/* A shape cue beside the gold border; aria-pressed already announces it. */}
              {chosen && <span className="arcade-card-tag" aria-hidden="true">Selected</span>}
            </span>
            <strong>{game.title}</strong>
            {mode && <span>{mode.description}</span>}
          </span>
        </button>;
      })}
    </div>
    <div className="arcade-lobby-action">{children}</div>
  </section>;
}
