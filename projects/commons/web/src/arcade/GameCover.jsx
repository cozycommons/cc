import React from 'react';
import ModeArt from './ModeArt';
import {resolveThumb} from './gameLinks.js';

function BlockBoard() {
  const pieces = [
    [0, 11, '#33d7fe'], [1, 11, '#33d7fe'], [2, 11, '#33d7fe'], [3, 11, '#33d7fe'],
    [4, 11, '#ffd65d'], [5, 11, '#ffd65d'], [4, 10, '#ffd65d'], [5, 10, '#ffd65d'],
    [6, 11, '#8ee64f'], [7, 11, '#8ee64f'], [8, 11, '#468fff'], [9, 11, '#468fff'],
    [7, 10, '#8ee64f'], [8, 10, '#8ee64f'], [9, 10, '#468fff'], [9, 9, '#468fff'],
    [3, 5, '#d280f4'], [4, 5, '#d280f4'], [5, 5, '#d280f4'], [4, 4, '#d280f4'],
  ];
  return <svg className="portal-board-art" viewBox="0 0 160 144" width="240" height="216" aria-hidden="true">
    <rect x="25" y="9" width="108" height="127" rx="12" fill="#102b45" />
    <rect x="29" y="13" width="100" height="119" rx="9" fill="#f5fbff" />
    <rect x="40" y="19" width="80" height="105" rx="3" fill="#132536" />
    <path d="M48 24v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96m8-96v96M40 32h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80m-80 8h80" stroke="#294157" fill="none" />
    <rect x="5" y="29" width="30" height="29" rx="5" fill="#0d2c4a" stroke="#f3faff" strokeWidth="2" />
    <path d="M11 40h16v5H11zm5-5h6v5h-6z" fill="#fc885c" />
    <rect x="124" y="29" width="30" height="62" rx="5" fill="#0d2c4a" stroke="#f3faff" strokeWidth="2" />
    <path d="M131 41h16v5h-16zm0 15h10v10h-10zm0 23h10v5h-10zm6-5h10v5h-10z" fill="#a6f380" />
    {pieces.map(([x,y,color]) => <g key={x + ',' + y} transform={'translate(' + (40+x*8) + ' ' + (24+y*8) + ')'} shapeRendering="crispEdges">
      <rect width="7.5" height="7.5" fill={color} />
      <path d="M1 7V1h6" stroke="#fff" strokeOpacity=".65" fill="none" />
    </g>)}
  </svg>;
}

const GameCover = React.memo(function GameCover({game, transparent = false, priority = false}) {
  const thumb = resolveThumb(game);
  return <span className="portal-cover" data-mode={game.id}>
    {game.id === 'rstris' && !thumb ? <BlockBoard /> :
      <ModeArt mode={game.id === 'shell-practice' ? 'practice' : game.id === 'rstris' ? 'sprint' : game.id} kind={game.kind} coop={game.coop} thumb={thumb} transparent={transparent} priority={priority} />}
  </span>;
});

export default GameCover;
