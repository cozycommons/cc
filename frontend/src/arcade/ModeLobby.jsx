import React from 'react';

const MODES = {
  sprint: {title: 'Sprint', label: '01 / TIME ATTACK', description: 'Clear 40 lines. Chase your fastest finish.'},
  marathon: {title: 'Marathon', label: '02 / ENDURANCE', description: 'Build a high score as the pace climbs.'},
  battle: {title: 'Battle', label: '03 / VS CPU', description: 'Outlast the built-in opponent.'},
};
export const PREVIEW_GAMES = Object.entries(MODES).map(([id, {title}]) => ({id, title}));

function Blocks({cells, color}) {
  return cells.map(([x, y]) => <g key={x + ':' + y} transform={'translate(' + x + ' ' + y + ')'}>
    <path fill={color} d="M0 0h6v6H0z"/><path fill="#fff" opacity=".45" d="M0 0h6v1H1v4H0z"/>
    <path fill="#15152b" opacity=".45" d="M5 1h1v5H1V5h4z"/>
  </g>);
}

// Original, grid-drawn artwork. The viewport is displayed at whole multiples.
function ModeArt({mode}) {
  return <svg className="arcade-mode-art" viewBox="0 0 64 40" width="192" height="120" shapeRendering="crispEdges" aria-hidden="true">
    {mode === 'sprint' ? <>
      <path fill="#013c45" d="M6 10h15v2H6zm-2 9h20v2H4zm6 10h14v2H10zm39-14h10v2H49zm1 14h10v2H50z"/>
      <path fill="#fff3b0" d="M31 6h12v3H31zm4 3h4v4h-4zm-8 4h20v3H27zm-3 3h26v15H24zm3 15h20v3H27z"/>
      <path fill="#16213a" d="M30 16h14v2H30zm-3 3h20v9H27zm3 9h14v3H30z"/>
      <path fill="#ee7869" d="M36 18h2v7h-7v-2h5z"/><path fill="#f7fafe" d="M51 6h2v6h-2zm-2 2h6v2h-6z"/>
    </> : mode === 'marathon' ? <>
      <path fill="#4d2654" d="M5 7h54v1H5zm0 8h54v1H5zm0 8h54v1H5zm0 8h54v1H5z"/>
      <path fill="#ffd27f" d="M46 4h12v2H46zm5 2h2v7h-2zm-4 2h10v2H47z"/>
      <Blocks color="#ff9065" cells={[[9,29],[16,29],[23,29],[30,29],[37,29],[44,29],[51,29]]}/>
      <Blocks color="#e78bdb" cells={[[16,22],[23,22],[23,15],[30,22]]}/>
      <Blocks color="#fff090" cells={[[37,22],[44,22],[44,15],[51,15]]}/>
      <Blocks color="#5de6cb" cells={[[30,8],[37,8],[37,15]]}/>
    </> : <>
      <path fill="#fff8d2" d="M31 7h8v2h-3v7h-3v6h-3v5h-3v6h-4v-2h2v-6h3v-6h3v-6h3V9h-3z"/>
      <Blocks color="#69ead5" cells={[[8,12],[15,12],[15,19],[22,19]]}/>
      <Blocks color="#ff8a71" cells={[[43,12],[50,12],[43,19],[50,19]]}/>
      <path fill="#ffd77c" d="M11 4h2v6h-2zM9 6h6v2H9zm44 22h2v7h-2zm-2 2h6v2h-6z"/>
    </>}
  </svg>;
}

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
        return <button type="button" className="arcade-mode-card" data-mode={game.id} key={game.id}
          aria-label={game.title} aria-pressed={game.id === selected} onClick={() => onSelect(game.id)}>
          <span className="arcade-illustration"><ModeArt mode={game.id}/></span>
          <span className="arcade-card-body">
            <span className="arcade-card-kicker">{mode?.label || 'ARCADE'}</span>
            <strong>{game.title}</strong>
            {mode && <span>{mode.description}</span>}
          </span>
        </button>;
      })}
    </div>
    <div className="arcade-lobby-action">{children}</div>
  </section>;
}
