import React from 'react';
import { createRoot } from 'react-dom/client';
import CoachViewer3D from '../src/coach/CoachViewer3D.jsx';
import { csgo } from '../src/coach/engine/cs2-viewer.js';
import { showPlaces } from './place-names.js';
import controls from './places.html?raw';
import './places.css';

function sourceMap(viewer) {
  const map = csgo.createMap(viewer);
  const { $ } = viewer;
  const template = document.createElement('template');
  template.innerHTML = controls;
  $('stage').append(template.content);
  $('calls').closest('label').after($('naming-wrap'));
  const load = map.load.bind(map);
  let annotated = null;
  map.load = async (round) => {
    await load(round);
    if (annotated === round.map) return;
    await showPlaces(round.map, { ...viewer, map }, !round.id);
    annotated = round.map;
  };
  return map;
}

const query = new URLSearchParams(location.search);
const gameId = query.get('game') || 'valorant';
const replay = query.get('replay');
const map = query.get('map');
const mode = query.get('view') || (replay && gameId === 'valorant' ? 'study' : 'round');
const localSession = {
  query: query.toString(),
  game: gameId === 'csgo' ? { ...csgo, createMap: sourceMap } : null,
};

createRoot(document.getElementById('root')).render(
  <CoachViewer3D
    localSession={localSession}
    gameId={gameId}
    mapMeta={{ map_id: map, display_name: map }}
    matchId={replay}
    initialMode={mode}
    isCloudMatch={false}
    onBack={() => location.assign('/')}
  />,
);
