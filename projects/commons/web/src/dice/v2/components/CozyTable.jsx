import React from 'react';
import { Link } from 'react-router-dom';
import CozyMascot from '../../../components/CozyMascot.jsx';
import '../../../components/SiteHeader.css';
import { DiceIcon } from '../../../projects/ProjectIcons.jsx';

const DIE_PIPS = [[2, 2], [6, 2], [4, 4], [2, 6], [6, 6]];
const PAW_COLUMNS = [0, 24];

function PixelSvg({ width, height, scale, className, children }) {
  return (
    <svg
      className={className}
      viewBox={`0 0 ${width} ${height}`}
      width={width * scale}
      height={height * scale}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

function PixelDie({ scale, className }) {
  return (
    <PixelSvg width={9} height={9} scale={scale} className={className}>
      <path fill="#6B4532" d="M1 0h7v1h1v7h-1v1h-7v-1h-1v-7h1z" />
      <path fill="#FFFAF0" d="M1 1h7v7h-7z" />
      <path fill="#E2D2B4" d="M1 7h7v1h-7zM7 1h1v7h-1z" />
      {DIE_PIPS.map(([x, y]) => (
        <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill={x === 4 ? '#B0512E' : '#3E2419'} />
      ))}
    </PixelSvg>
  );
}

function PixelCup() {
  return (
    <PixelSvg width={10} height={13} scale={3}>
      <path fill="#6B4532" d="M0 0h10v5h-1v5h-1v3h-6v-3h-1v-5h-1z" />
      <path fill="#FFFAF0" d="M1 1h8v4h-1v5h-1v2h-4v-2h-1v-5h-1z" />
      <path fill="#E3AE3F" d="M1 3h8v2h-1v5h-1v2h-4v-2h-1v-5h-1z" />
      <path fill="#FFF0C9" d="M1 2h8v1h-8zM2 4h1v4h-1z" />
    </PixelSvg>
  );
}

export function PeekingMascot({ scale = 3 }) {
  return (
    <PixelSvg width={32} height={23} scale={scale} className="dv-peek">
      <svg width="32" height="32"><CozyMascot size={32} animated /></svg>
    </PixelSvg>
  );
}

export function CozyTable({ children }) {
  return (
    <div className="dv-cozy-table">
      <div className="dv-cozy-host">
        <PeekingMascot />
        <PixelDie scale={3} className="dv-tossed-die" />
      </div>
      {children}
      <PixelSvg width={32} height={5} scale={3} className="dv-paws">
        {PAW_COLUMNS.map((x) => (
          <g key={x}>
            <path fill="#A85D43" d={`M${x + 1} 0h3v1h1v3h-1v1h-3v-1h-1v-3h1z`} />
            <path fill="#FBD9B8" d={`M${x + 1} 1h3v3h-3z`} />
            <path fill="#EAB18C" d={`M${x + 2} 3h1v1h-1z`} />
          </g>
        ))}
      </PixelSvg>
    </div>
  );
}

export function OpenTable() {
  return (
    <div className="dv-board dv-open-table" aria-hidden="true">
      <div className="dv-board-sides">
        {['blue', 'clay'].map((team) => (
          <div key={team} className="dv-side" data-team={team}><PixelCup /><PixelCup /></div>
        ))}
      </div>
    </div>
  );
}

export function CozyHomeLink() {
  return (
    <Link to="/" className="dv-home-link" aria-label="Cozy Commons home">
      <CozyMascot size={32} animated />
    </Link>
  );
}

export function DiceMark() {
  return <span className="dv-dice-mark"><DiceIcon /></span>;
}

export function EmptyArt() {
  return (
    <div className="dv-empty-art">
      <CozyMascot size={64} animated />
      <PixelDie scale={2} />
    </div>
  );
}
