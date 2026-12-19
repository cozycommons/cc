import React from 'react';
import { pixelRuns } from '../../../components/CozyMascot.jsx';

const GRID = [
  '................................',
  '................................',
  '...............BBBBBBBBBBBBBB...',
  '..............BBCCCCCCCCCCCCBB..',
  '..............BCCCCCCCDDDDDDEB..',
  '..............BCDFFDDDDDDDDDEB..',
  '..............BCDFFDDDDDDDDDEB..',
  '..............BCDDDDDDDDDDDDEB..',
  '..............BCDDDDDDDDDDDDEB..',
  '..............BCDDDDDDDDDDDDEB..',
  '..............BCDDDDDDDDDDDDEB..',
  '..............BCDDDDDDDDDDDDEB..',
  '..............BCDDDDDDDDDDDDEB..',
  '..GGGGGGGGGGGGGGGGDDDDDDDFFDEB..',
  '.GGIIIIIIIIIIIIIIGGDDDDDDFFDEB..',
  '.GIIIIIIIIHHHHHHHJGEEEEEEEEEEB..',
  '.GIHAAHHHHHHHHAAHJGEEEEEEEEEBB..',
  '.GIHAAHHHHHHHHAAHJGBBBBBBBBBB...',
  '.GIHHHHHHHHHHHHHHJG.............',
  '.GIHHHHHHHHHHHHHHJG.............',
  '.GIHHHHHHHHHHHHHHJG.............',
  '.GIHHHHHHAAHHHHHHJG.............',
  '.GIHHHHHHAAHHHHHHJG.............',
  '.GIHHHHHHHHHHHHHHJG.............',
  '.GIHHHHHHHHHHHHHHJG.............',
  '.GIHHHHHHHHHHHHHHJG.............',
  '.GIHAAHHHHHHHHAAHJG.............',
  '.GIHAAHHHHHHHHAAHJG.............',
  '.GJJJJJJJJJJJJJJJJG.............',
  '.GGJJJJJJJJJJJJJJGG.............',
  '..GGGGGGGGGGGGGGGG..............',
  '................................',
];

const PALETTE = {
  A: '#fff0d6',
  B: '#8a6a4a',
  C: '#fffaf0',
  D: '#f2eadb',
  E: '#dcc9a8',
  F: '#4a3226',
  G: '#7d3522',
  H: '#c4673f',
  I: '#e08a5c',
  J: '#9c4a2d',
};

const PATHS = pixelRuns(GRID, Object.keys(PALETTE));

export default function DiceLogo({ size = 32 }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      {PATHS.map(([color, d]) => <path key={color} stroke={PALETTE[color]} d={d} />)}
    </svg>
  );
}
